import { AppConfig } from "../types";

export function validateConfig(config: AppConfig): void {
  if (!config.project) throw new Error("project is required");
  if (!config.application) throw new Error("application is required");
  if (!config.naming?.namePrefix) throw new Error("naming.namePrefix is required");
  if (!config.naming?.ssmPrefix) throw new Error("naming.ssmPrefix is required");
  if (!config.naming?.secretPrefix) throw new Error("naming.secretPrefix is required");

  if (!config.environments || Object.keys(config.environments).length === 0) {
    throw new Error("environments is required");
  }

  if (!Array.isArray(config.stages) || config.stages.length === 0) {
    throw new Error("at least one stage is required");
  }

  for (const stage of config.stages) {
    if (!stage.id) throw new Error("each stage requires id");
    if (!stage.stageName) throw new Error(`stage ${stage.id}: stageName is required`);
    if (!stage.envKey) throw new Error(`stage ${stage.id}: envKey is required`);

    if (!config.environments[stage.envKey]) {
      throw new Error(`stage ${stage.id}: envKey '${stage.envKey}' not found in environments`);
    }

    if (!stage.networkLookup?.vpcIdParameterName) {
      throw new Error(`stage ${stage.id}: networkLookup.vpcIdParameterName is required`);
    }
    if (!stage.networkLookup?.privateSubnetIdsParameterName) {
      throw new Error(`stage ${stage.id}: networkLookup.privateSubnetIdsParameterName is required`);
    }
    if (!stage.networkLookup?.vpcCidr) {
      throw new Error(`stage ${stage.id}: networkLookup.vpcCidr is required`);
    }
    if (!stage.networkLookup?.availabilityZones?.length) {
      throw new Error(`stage ${stage.id}: networkLookup.availabilityZones is required`);
    }

    if (!stage.entitlement) {
      throw new Error(`stage ${stage.id}: entitlement is required`);
    }
    if (stage.entitlement.enabled && !stage.entitlement.auth0SecretName) {
      throw new Error(`stage ${stage.id}: entitlement.auth0SecretName is required when enabled`);
    }

    // IRSA is required whenever the lambda entitlement backend is enabled —
    // the Requestor pod cannot invoke the Lambda without it.
    if (stage.entitlement.enabled) {
      if (!stage.irsa) {
        throw new Error(`stage ${stage.id}: irsa is required when entitlement.enabled`);
      }
      if (!stage.irsa.oidcProviderArn) {
        throw new Error(`stage ${stage.id}: irsa.oidcProviderArn is required`);
      }
      // Catch a malformed/wrong ARN at config-load time rather than at synth,
      // where it would surface as a broken trust policy. The host/path after
      // ":oidc-provider/" is parsed to build the IAM condition keys.
      if (!stage.irsa.oidcProviderArn.includes(":oidc-provider/")) {
        throw new Error(
          `stage ${stage.id}: irsa.oidcProviderArn does not look like an OIDC provider ARN ` +
          `(expected it to contain ':oidc-provider/'): ${stage.irsa.oidcProviderArn}`
        );
      }
      if (!stage.irsa.namespace) {
        throw new Error(`stage ${stage.id}: irsa.namespace is required`);
      }

      // The OIDC provider ARN embeds an account id; it must match the account
      // the stage deploys to. A wrong-account provider (an easy copy-paste slip
      // between near-identical stage blocks) produces a role that synths and
      // deploys clean but can never be assumed — a silent failure at pod start.
      const env = config.environments[stage.envKey];
      const arnAccount = stage.irsa.oidcProviderArn.split(":")[4];
      if (env && env.account && arnAccount && arnAccount !== env.account) {
        throw new Error(
          `stage ${stage.id}: irsa.oidcProviderArn account (${arnAccount}) does not match ` +
          `environment '${stage.envKey}' account (${env.account}) — a wrong-account OIDC ` +
          `provider produces an un-assumable role`
        );
      }
    }
  }
}