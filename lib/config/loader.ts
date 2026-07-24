import * as fs from "fs";
import * as path from "path";
import * as cdk from "aws-cdk-lib";
import {
  AppConfig,
  EnvironmentTarget,
  EntitlementConfig,
  IrsaConfig,
  ResolvedEntitlementConfig,
  ResolvedIrsaConfig,
  ResolvedNetworkLookupConfig,
  ResolvedStageConfig,
  StageConfig,
} from "../types";
import { validateConfig } from "./schema";

export function loadAppConfig(configPath: string): AppConfig {
  const absolutePath = path.resolve(configPath);
  const config = JSON.parse(fs.readFileSync(absolutePath, "utf8")) as AppConfig;
  validateConfig(config);
  return config;
}

function resolveEnvironmentTarget(
  environments: Record<string, EnvironmentTarget>,
  envKey: string
): EnvironmentTarget {
  const resolved = environments[envKey];
  if (!resolved) {
    throw new Error(`Unknown envKey: ${envKey}`);
  }
  return resolved;
}

function resolveRemovalPolicy(value?: string, isProd?: boolean): cdk.RemovalPolicy {
  if (value) {
    return value.toUpperCase() === "RETAIN"
      ? cdk.RemovalPolicy.RETAIN
      : cdk.RemovalPolicy.DESTROY;
  }
  return isProd ? cdk.RemovalPolicy.RETAIN : cdk.RemovalPolicy.DESTROY;
}

function resolveEntitlementConfig(
  entitlement: EntitlementConfig,
  namePrefix: string,
  envName: string,
  isProd: boolean
): ResolvedEntitlementConfig {
  return {
    enabled: entitlement.enabled,
    auth0SecretName: entitlement.auth0SecretName ?? "",
    functionName: `${namePrefix}-${envName}-rems-entitlement-sync`,
    logRetentionDays: entitlement.logRetentionDays ?? 30,
    removalPolicy: resolveRemovalPolicy(entitlement.removalPolicy, isProd),
  };
}

function resolveIrsaConfig(
  irsa: IrsaConfig,
  namePrefix: string,
  envName: string
): ResolvedIrsaConfig {
  return {
    oidcProviderArn: irsa.oidcProviderArn,
    namespace: irsa.namespace,
    serviceAccountName: irsa.serviceAccountName ?? "requestor-sa",
    // Default follows the functionName convention. If you created the role
    // out-of-band (e.g. the incident CLI script) set roleName explicitly here
    // to the live name so `cdk import` is zero-diff.
    roleName: irsa.roleName ?? `${namePrefix}-${envName}-requestor-service-role`,
  };
}

export function resolveStageConfig(
  appConfig: AppConfig,
  stage: StageConfig
): ResolvedStageConfig {
  const envTarget = resolveEnvironmentTarget(appConfig.environments, stage.envKey);
  const isProd = envTarget.name === "prod" || envTarget.name === "production";

  return {
    id: stage.id,
    stageName: stage.stageName,
    envTarget,
    networkLookup: {
      envKey: stage.networkLookup.envKey ?? stage.envKey,
      vpcIdParameterName: stage.networkLookup.vpcIdParameterName,
      privateSubnetIdsParameterName: stage.networkLookup.privateSubnetIdsParameterName,
      vpcCidr: stage.networkLookup.vpcCidr,
      availabilityZones: stage.networkLookup.availabilityZones,
    },
    entitlement: resolveEntitlementConfig(
      stage.entitlement,
      appConfig.naming.namePrefix,
      envTarget.name,
      isProd
    ),
    // IRSA is only meaningful when the lambda entitlement backend is in play.
    // Validation guarantees stage.irsa is present when entitlement.enabled.
    irsa: stage.entitlement.enabled
      ? resolveIrsaConfig(stage.irsa!, appConfig.naming.namePrefix, envTarget.name)
      : undefined,
  };
}