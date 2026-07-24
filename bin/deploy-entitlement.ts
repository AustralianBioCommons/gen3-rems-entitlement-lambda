#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { loadAppConfig, resolveStageConfig } from "../lib/config/loader";
import { EntitlementStack } from "../lib/stacks/entitlement-stack";

const app = new cdk.App();

const configPath = app.node.tryGetContext("config");
if (!configPath) {
  throw new Error("Missing CDK context key: config. Pass -c config=<path>");
}

const config = loadAppConfig(configPath);

cdk.Tags.of(app).add("Project", config.project);
cdk.Tags.of(app).add("Application", config.application);
if (config.owner) {
  cdk.Tags.of(app).add("Owner", config.owner);
}
for (const [key, value] of Object.entries(config.tags ?? {})) {
  cdk.Tags.of(app).add(key, value);
}

const stageFilter = app.node.tryGetContext("stageName");

for (const stageConfig of config.stages) {
  if (stageFilter && stageConfig.stageName !== stageFilter) {
    continue;
  }
  const resolved = resolveStageConfig(config, stageConfig);

  if (!resolved.entitlement.enabled) {
    continue;
  }

  // validateConfig guarantees irsa is present whenever entitlement is enabled,
  // but TypeScript can't infer that cross-function invariant. Assert it here so
  // the type narrows from `ResolvedIrsaConfig | undefined` to `ResolvedIrsaConfig`
  // and any future regression fails loud instead of passing undefined through.
  if (!resolved.irsa) {
    throw new Error(
      `stage ${stageConfig.id}: entitlement is enabled but irsa did not resolve ` +
      `(this should have been caught by validateConfig)`
    );
  }

  const stack = new EntitlementStack(app, `${stageConfig.id}Entitlement`, {
    env: {
      account: resolved.envTarget.account,
      region: resolved.envTarget.region,
    },
    project: config.project,
    application: config.application,
    namePrefix: config.naming.namePrefix,
    ssmPrefix: config.naming.ssmPrefix,
    secretPrefix: config.naming.secretPrefix,
    envTarget: resolved.envTarget,
    networkLookup: resolved.networkLookup,
    entitlement: resolved.entitlement,
    irsa: resolved.irsa,
  });

  cdk.Tags.of(stack).add("Project", config.project);
  cdk.Tags.of(stack).add("Application", config.application);
  cdk.Tags.of(stack).add("Environment", resolved.envTarget.name);
}