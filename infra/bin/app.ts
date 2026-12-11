#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import { CareQuestStack } from '../lib/carequest-stack';

const app = new cdk.App();
new CareQuestStack(app, 'CareQuestStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT ?? '000000000000',
    region: process.env.CDK_DEFAULT_REGION ?? 'ap-northeast-1',
  },
});

// Opt-in security report (cdk-nag AWS Solutions rules). Off by default so the
// normal synth and tests are unchanged; CI runs it as a non-blocking step.
if (process.env.CDK_NAG === '1') {
  cdk.Aspects.of(app).add(new AwsSolutionsChecks({ reports: true, verbose: true }));
}
