import * as cdk from "aws-cdk-lib";

export interface EnvironmentTarget {
  name: string;
  account: string;
  region: string;
}

export interface AppConfig {
  project: string;
  application: string;
  owner?: string;
  tags?: Record<string, string>;
  naming: NamingConfig;
  environments: Record<string, EnvironmentTarget>;
  stages: StageConfig[];
}

export interface NamingConfig {
  namePrefix: string;
  ssmPrefix: string;
  secretPrefix: string;
}

export interface StageConfig {
  id: string;
  stageName: string;
  envKey: string;
  networkLookup: NetworkLookupConfig;
  entitlement: EntitlementConfig;
  irsa?: IrsaConfig;
}

export interface NetworkLookupConfig {
  envKey?: string;
  vpcIdParameterName: string;
  privateSubnetIdsParameterName: string;
  vpcCidr: string;
  availabilityZones: string[];
}

export interface EntitlementConfig {
  enabled: boolean;
  // Secrets Manager secret holding Auth0 Management API credentials.
  // Must contain: client_id, client_secret, domain, audience
  auth0SecretName: string;
  // Log retention in days (default: 30)
  logRetentionDays?: number;
  // Removal policy for log group: DESTROY (default for non-prod) or RETAIN
  removalPolicy?: "DESTROY" | "RETAIN";
}

export interface ResolvedNetworkLookupConfig {
  envKey: string;
  vpcIdParameterName: string;
  privateSubnetIdsParameterName: string;
  vpcCidr: string;
  availabilityZones: string[];
}

export interface ResolvedEntitlementConfig {
  enabled: boolean;
  auth0SecretName: string;
  functionName: string;
  logRetentionDays: number;
  removalPolicy: cdk.RemovalPolicy;
}

export interface ResolvedStageConfig {
  id: string;
  stageName: string;
  envTarget: EnvironmentTarget;
  networkLookup: ResolvedNetworkLookupConfig;
  entitlement: ResolvedEntitlementConfig;
  irsa?: ResolvedIrsaConfig;
}

export interface BaseNamingProps {
  project: string;
  application: string;
  namePrefix: string;
  ssmPrefix: string;
  secretPrefix: string;
}

export interface EntitlementStackProps extends cdk.StackProps, BaseNamingProps {
  envTarget: EnvironmentTarget;
  networkLookup: ResolvedNetworkLookupConfig;
  entitlement: ResolvedEntitlementConfig;
  irsa: RequestorIrsaProps;
}

/**
 * IRSA wiring for the Gen3 Requestor service account.
 *
 * The EKS cluster is deployed via Helm/ArgoCD (not CDK), so its IAM OIDC
 * provider already exists and is imported by ARN. The provider ARN MUST be a
 * concrete string (not a CloudFormation token): it is parsed to derive the
 * issuer host/path used as IAM trust-policy condition keys, and condition
 * keys cannot be tokens.
 */
export interface RequestorIrsaProps {
  /**
   * ARN of the cluster's registered IAM OIDC provider, e.g.
   * arn:aws:iam::891377157203:oidc-provider/oidc.eks.ap-southeast-2.amazonaws.com/id/ABCDEF0123456789
   *
   * Find it with:
   *   ISSUER=$(aws eks describe-cluster --name <cluster> --region <region> \
   *     --query 'cluster.identity.oidc.issuer' --output text)
   *   aws iam list-open-id-connect-providers \
   *     --query "OpenIDConnectProviderList[?contains(Arn, '${ISSUER#https://}')].Arn" \
   *     --output text
   */
  readonly oidcProviderArn: string;

  /** Kubernetes namespace the Requestor pod runs in, e.g. "prodacdc". */
  readonly namespace: string;

  /** ServiceAccount the Requestor pod mounts, e.g. "requestor-sa". */
  readonly serviceAccountName: string;

  /**
   * Optional fixed role name. Set it if you want a stable ARN to hardcode in
   * the Helm SA annotation; omit to let CDK autogenerate (then read the ARN
   * from the SSM parameter / stack output instead).
   */
  readonly roleName?: string;
}

/**
 * Raw IRSA config for a stage (as it appears in the JSON config file).
 * Required whenever the stage's entitlement backend is enabled.
 */
export interface IrsaConfig {
  /**
   * ARN of the cluster's registered IAM OIDC provider, e.g.
   * arn:aws:iam::891377157203:oidc-provider/oidc.eks.ap-southeast-2.amazonaws.com/id/ABCDEF0123456789
   */
  readonly oidcProviderArn: string;

  /** Namespace the Requestor pod runs in, e.g. "cad" (dev) / "prodacdc" (prod). */
  readonly namespace: string;

  /** ServiceAccount the Requestor pod mounts. Defaults to "requestor-sa". */
  readonly serviceAccountName?: string;

  /**
   * Fixed IAM role name. Defaults to
   * `${namePrefix}-${envName}-requestor-service-role`.
   * Set explicitly to match an out-of-band / script-created role so that
   * `cdk import` is zero-diff.
   */
  readonly roleName?: string;
}

/** Fully-resolved IRSA config (all defaults applied). */
export interface ResolvedIrsaConfig {
  readonly oidcProviderArn: string;
  readonly namespace: string;
  readonly serviceAccountName: string;
  readonly roleName: string;
}