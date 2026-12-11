# cdk-nag findings (AWS Solutions rules) — baseline 2026-12-11

How to reproduce (no AWS account needed):

```bash
cd infra
npm ci
CDK_NAG=1 npx cdk synth --quiet -o cdk.out.nag --no-staging
# report: cdk.out.nag/AwsSolutions--CareQuestStack-NagReport.csv
```

Opt-in (`CDK_NAG=1`): the normal synth and the 105 infra tests are unchanged. CI runs it as a separate non-blocking step and prints the count. With findings present the synth exits non-zero; that is expected for a report-only step.

## Baseline: 21 non-compliant findings, 12 rules

| Rule | Level | Count | Resource | First reading | Owner decision |
|---|---|---|---|---|---|
| APIG4 / COG4 — method without authorization / without a Cognito authorizer | Error | 3 + 3 | `GET /health`, `GET /presence`, `POST /feedback` | Likely intentional public endpoints (health check, presence, anonymous feedback). Needs a written reason per method before suppressing | pending |
| APIG1 — no access logging | Error | 1 | `CareQuestApi/DeploymentStage.dev` | Candidate fix: access logs to CloudWatch Logs, short retention, no bodies | pending |
| APIG6 — CloudWatch logging not enabled for all methods | Error | 1 | same stage | Candidate fix together with APIG1 (`loggingLevel: ERROR`) | pending |
| APIG2 — no request validation | Error | 1 | `CareQuestApi` | Candidate fix: a request validator for body/params on POST routes | pending |
| APIG3 — stage not associated with WAFv2 | Warning | 1 | same stage | CareReady has a WAF web ACL in code but off by default for cost (about US$7/month, decision 2026-08-17); the same trade-off applies here | pending |
| COG1 — password policy weaker than the rule | Error | 1 | `CareQuestUserPool` | Check the current policy against the rule (length 8, all character classes) | pending |
| COG2 — MFA not required | Warning | 1 | `CareQuestUserPool` | Optional TOTP is a candidate | pending |
| COG8 — not on the Plus feature plan | Error | 1 | `CareQuestUserPool` | Per-user cost; probably accept with a reason | pending |
| IAM4 — AWS managed policy | Error | 4 | Lambda service roles, API Gateway CloudWatch role | CDK defaults (`AWSLambdaBasicExecutionRole`, `AmazonAPIGatewayPushToCloudWatchLogs`); commonly accepted with a reason | pending |
| L1 — Lambda not on the latest runtime | Error | 3 | `CareQuestApiHandler`, `CareQuestFeedbackHandler`, `CareQuestFeedbackDigestHandler` | cdk-nag compares against `nodejs26.x`, which is a **preview** runtime (not for production per AWS). `nodejs24.x` is the newest GA runtime, deprecation 2028-04-30. Suggest: accept with this reason; revisit when 26 is GA | pending |
| SNS3 — topic does not enforce SSL for publishers | Error | 1 | `CareQuestAlertTopic` | Candidate fix: `enforceSSL: true` (small change) | pending |

Static check of the synthesized template only. No resource changed in this PR.
