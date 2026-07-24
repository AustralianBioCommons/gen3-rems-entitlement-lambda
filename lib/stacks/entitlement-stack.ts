import * as cdk from "aws-cdk-lib";
import { Construct } from "constructs";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import * as ssm from "aws-cdk-lib/aws-ssm";
import { EntitlementStackProps } from "../types";

/**
 * Deploys the REMS entitlement sync Lambda in the Gen3 AWS account.
 *
 * The Lambda is invoked by the Gen3 Requestor pod (same account) via boto3
 * when REMS approves or revokes a data access application. It updates Auth0
 * role assignments via the Management API.
 *
 * The Lambda is placed in private VPC subnets for compliance. It reaches
 * Auth0 (public HTTPS) via the existing Gen3 NAT gateway.
 *
 * This stack also creates the IRSA role the Requestor pod assumes to invoke
 * the Lambda. Invoke permission is granted against the function object
 * directly (grantInvoke) so it stays scoped to exactly this function with no
 * hardcoded ARN. The cluster's OIDC provider is not CDK-managed (the cluster
 * is deployed via Helm/ArgoCD), so it is imported from props.irsa.
 *
 * Pre-requisites:
 *   1. Auth0 Management API M2M application created with scopes:
 *      read:roles, update:users
 *   2. Credentials stored in Secrets Manager:
 *      aws secretsmanager create-secret \
 *        --name "<auth0SecretName>" \
 *        --secret-string '{"client_id":"...","client_secret":"...","domain":"...","audience":"..."}' \
 *        --region ap-southeast-2
 *   3. Auth0 roles created with names matching REMS.GROUP_NAME_TEMPLATE
 *      (e.g. "program1_ausdiab_readonly")
 *   4. The cluster's IAM OIDC provider is registered (props.irsa.oidcProviderArn).
 *
 * Post-deploy:
 *   Set in Requestor helm values:
 *     REMS:
 *       ENTITLEMENT_BACKEND: lambda
 *       ENTITLEMENT_LAMBDA_NAME: <functionArn SSM output>
 *     serviceAccount:
 *       create: true
 *       name: <props.irsa.serviceAccountName>
 *       annotations:
 *         eks.amazonaws.com/role-arn: <requestorRoleArn SSM output>
 */
export class EntitlementStack extends cdk.Stack {
  public readonly functionArn: string;
  public readonly requestorRoleArn: string;

  constructor(scope: Construct, id: string, props: EntitlementStackProps) {
    super(scope, id, props);

    const envName = props.envTarget.name;
    const qualifiedName = `${props.namePrefix}-${envName}`;

    // ── VPC lookup via SSM ─────────────────────────────────────────────────
    const vpcId = ssm.StringParameter.valueForStringParameter(
      this,
      props.networkLookup.vpcIdParameterName
    );

    const subnetIdsRaw = ssm.StringParameter.valueForStringParameter(
      this,
      props.networkLookup.privateSubnetIdsParameterName
    );
    const subnetIds = cdk.Fn.split(",", subnetIdsRaw);

    const vpc = ec2.Vpc.fromVpcAttributes(this, "Vpc", {
      vpcId,
      availabilityZones: props.networkLookup.availabilityZones,
    });

    const subnets = props.networkLookup.availabilityZones.map((_, index) =>
      ec2.Subnet.fromSubnetId(
        this,
        `ImportedSubnet${index}`,
        cdk.Fn.select(index, subnetIds)
      )
    );

    // ── Auth0 Management API credentials ───────────────────────────────────
    const auth0Secret = secretsmanager.Secret.fromSecretNameV2(
      this,
      "Auth0ManagementSecret",
      props.entitlement.auth0SecretName
    );

    // ── Lambda security group ──────────────────────────────────────────────
    // allowAllOutbound=true — needs HTTPS to Auth0 via Gen3 NAT gateway
    const lambdaSG = new ec2.SecurityGroup(this, "EntitlementLambdaSG", {
      vpc,
      allowAllOutbound: true,
      description: `Security group for ${qualifiedName} REMS entitlement sync Lambda`,
    });

    // ── Lambda execution role ──────────────────────────────────────────────
    const lambdaRole = new iam.Role(this, "EntitlementLambdaRole", {
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      description: `Execution role for ${qualifiedName} REMS entitlement sync Lambda`,
    });

    // CloudWatch Logs
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "logs:CreateLogGroup",
          "logs:CreateLogStream",
          "logs:PutLogEvents",
        ],
        resources: ["*"],
      })
    );

    // VPC ENI management (required for VPC-attached Lambda)
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "ec2:CreateNetworkInterface",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DeleteNetworkInterface",
        ],
        resources: ["*"],
      })
    );

    // Read Auth0 credentials from Secrets Manager
    lambdaRole.addToPolicy(
      new iam.PolicyStatement({
        effect: iam.Effect.ALLOW,
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
        ],
        resources: [`${auth0Secret.secretArn}*`],
      })
    );

    // ── CloudWatch log group ───────────────────────────────────────────────
    const logGroup = new logs.LogGroup(this, "EntitlementLambdaLogGroup", {
      logGroupName: `/${props.ssmPrefix}/${props.project}/${props.application}/${envName}/entitlement-lambda`,
      retention: props.entitlement.logRetentionDays as logs.RetentionDays,
      removalPolicy: props.entitlement.removalPolicy,
    });

    // ── Lambda function ────────────────────────────────────────────────────
    const entitlementFn = new lambda.Function(this, "EntitlementLambda", {
      functionName: props.entitlement.functionName,
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: lambda.Code.fromAsset("lambda/entitlement-sync"),
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      role: lambdaRole,
      vpc,
      vpcSubnets: { subnets },
      securityGroups: [lambdaSG],
      logGroup,
      environment: {
        AUTH0_SECRET_NAME: props.entitlement.auth0SecretName,
        DEPLOY_ENV: envName,
      },
    });

    this.functionArn = entitlementFn.functionArn;

    // ── Requestor IRSA role (assumes-to-invoke this Lambda) ────────────────
    // The cluster is not CDK-managed, so its OIDC provider is imported.
    // The provider ARN must be a concrete string: we derive the issuer
    // host/path from it to build the IAM condition keys, and condition keys
    // cannot be CloudFormation tokens.
    const oidcProviderArn = props.irsa.oidcProviderArn;
    if (cdk.Token.isUnresolved(oidcProviderArn)) {
      throw new Error(
        "irsa.oidcProviderArn must be a concrete string (it is used to build " +
        "IAM condition keys, which cannot be tokens)."
      );
    }
    const oidcIssuerHostPath = oidcProviderArn.split(":oidc-provider/")[1];
    if (!oidcIssuerHostPath) {
      throw new Error(
        `irsa.oidcProviderArn does not look like an OIDC provider ARN: ${oidcProviderArn}`
      );
    }

    const subject = `system:serviceaccount:${props.irsa.namespace}:${props.irsa.serviceAccountName}`;

    const requestorRole = new iam.Role(this, "RequestorEntitlementInvokeRole", {
      roleName: props.irsa.roleName,
      description:
        `IRSA role for Gen3 Requestor (${props.irsa.namespace}/` +
        `${props.irsa.serviceAccountName}) to invoke the REMS entitlement Lambda`,
      assumedBy: new iam.FederatedPrincipal(
        oidcProviderArn,
        {
          StringEquals: {
            [`${oidcIssuerHostPath}:sub`]: subject,
            [`${oidcIssuerHostPath}:aud`]: "sts.amazonaws.com",
          },
        },
        "sts:AssumeRoleWithWebIdentity"
      ),
    });

    // Scope invoke to exactly this function — no hardcoded ARN, tracks the
    // function's identity (incl. version/alias) automatically.
    entitlementFn.grantInvoke(requestorRole);

    this.requestorRoleArn = requestorRole.roleArn;

    // ── SSM outputs ────────────────────────────────────────────────────────
    // Store the function ARN in SSM so it can be referenced by other stacks
    // and set manually in Requestor helm values.
    new ssm.StringParameter(this, "FunctionArnParameter", {
      parameterName: `${props.ssmPrefix}/${props.project}/${props.application}/${envName}/entitlement-lambda-arn`,
      stringValue: entitlementFn.functionArn,
      description: "Set as REMS.ENTITLEMENT_LAMBDA_NAME in Requestor helm values",
    });

    // Store the IRSA role ARN for the Requestor SA annotation.
    new ssm.StringParameter(this, "RequestorRoleArnParameter", {
      parameterName: `${props.ssmPrefix}/${props.project}/${props.application}/${envName}/requestor-irsa-role-arn`,
      stringValue: requestorRole.roleArn,
      description:
        "Set as eks.amazonaws.com/role-arn on the Requestor ServiceAccount annotation",
    });

    new cdk.CfnOutput(this, "EntitlementLambdaArn", {
      value: entitlementFn.functionArn,
      description: "Set as REMS.ENTITLEMENT_LAMBDA_NAME in Requestor config when using lambda backend",
      exportName: `${qualifiedName}-rems-entitlement-lambda-arn`,
    });

    new cdk.CfnOutput(this, "RequestorIrsaRoleArn", {
      value: requestorRole.roleArn,
      description:
        "Set as eks.amazonaws.com/role-arn on the Requestor ServiceAccount annotation",
      exportName: `${qualifiedName}-requestor-irsa-role-arn`,
    });
  }
}