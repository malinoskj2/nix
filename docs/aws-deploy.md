# House in the Rain on AWS: the owner's setup

House in the Rain deploys through its
[Deploy to AWS](https://github.com/malinoskj2/house-in-the-rain/blob/main/.github/workflows/deploy-aws.yml)
workflow. Its `preview` job runs `pulumi preview`, and its `deploy` job
applies exactly that plan after you approve it, each on a fresh GitHub runner
with a short-lived role session from GitHub OIDC. Previews and applies happen
there and nowhere else: the
[infrastructure guide](https://github.com/malinoskj2/house-in-the-rain/blob/main/infra/README.md#trusted-release-preparation)
forbids running the stack's program with cloud credentials on a machine that
agents share, and `home` is one.

What stays with you is the one-time setup the workflow depends on, approving
the paid CloudFront Pro plan, and read-only checks. `home` has two tools for
that, in its profile only and never in agent sandboxes:

- `aws`, the AWS CLI v2, which includes `pricing-plan-manager`
- `pulumi` 3.280.0 ([`pkgs/vendor/pulumi-cli/`](../pkgs/vendor/pulumi-cli)), the release
  and SHA-256 digest the workflow pins, for `pulumi stack init` and reading
  stack outputs. Neither runs the stack's program.

Run everything here in your own terminal on `home`, never in an agent's, and
never give an agent these profiles or keys.

## Your sign-in: IAM Identity Center

Use IAM Identity Center (AWS SSO). `aws sso login` opens a browser, you sign
in with your Identity Center user and MFA, and the CLI caches a token for a few
hours and role credentials for one. Nothing long-lived is stored on `home`, and
CloudTrail records each session under your user's name. An IAM user's access
key, the alternative, never expires on its own and has to be stored and
rotated.

Identity Center gives access to AWS accounts only through an organization
instance, which needs AWS Organizations. For a standalone account, creating an
organization is free and makes that account its management account; nothing
else changes for the site.

Two permission sets:

| Permission set | Policy | Use |
| --- | --- | --- |
| `ReadOnlyAccess` | AWS managed `ReadOnlyAccess` | `get-caller-identity`, inspecting roles, buckets, the distribution and the Pro plan |
| `AdministratorAccess` | AWS managed `AdministratorAccess` | the one-time setup below, approving the Pro plan, reviewed destructive changes |

A cached session can be used by anything running as jesse on `home` until it
expires, the host bots included. Sandboxes can't use it: `~/.aws` isn't
mounted in them. Sign in only when you need it and run `aws sso logout`
afterwards.

### Setting it up

In the AWS console, as the account's root user or an existing administrator:

1. **Organizations**: choose **Create an organization**, unless the account
   already belongs to one you manage.
2. **IAM Identity Center**, in `us-east-1`: choose **Enable**. Under
   **Settings → Authentication**, require MFA at every sign-in. Note the
   **AWS access portal URL**.
3. **Users**: add yourself, accept the invitation, set a password and register
   an MFA device.
4. **Permission sets**: create `ReadOnlyAccess` and `AdministratorAccess` from
   the predefined policies of those names.
5. **AWS accounts**: select the account and assign your user both sets.

Then on `home`:

```sh
aws configure sso --profile rain-readonly
aws configure sso --profile rain-admin
```

Answer the first with session name `rain`, the portal URL, SSO region
`us-east-1` and the default scope, then pick the account, `ReadOnlyAccess`,
client region `us-east-1` and output `json`. The second reuses session `rain`
and picks `AdministratorAccess`. They write only `~/.aws/config`, which holds
no secret.

```sh
aws sso login --sso-session rain
aws sts get-caller-identity --profile rain-readonly
aws sts get-caller-identity --profile rain-admin
```

Each prints the account ID and an `Arn` ending in
`AWSReservedSSO_ReadOnlyAccess_…/<you>` or
`AWSReservedSSO_AdministratorAccess_…/<you>`.

### If you can't use Identity Center

Create an IAM user without console access, attach only `ReadOnlyAccess`, and
create one access key for **Command Line Interface**. Keep it in `home`'s
secret store as an app profile, never in `~/.aws` or another file:

```sh
secret add house-in-the-rain-readonly-aws-access-key-id --env house-in-the-rain readonly
secret add house-in-the-rain-readonly-aws-secret-access-key --env house-in-the-rain readonly
secret apply
secret run house-in-the-rain readonly -- aws sts get-caller-identity --region us-east-1
```

Do the one-time setup and the plan approval from the console or a root-user
session, not with a stored key. To rotate, create a second key, `secret rotate`
both names, `secret apply`, check `get-caller-identity`, then deactivate and
delete the old key.

## What the workflow needs in AWS

[Deploying to AWS](https://github.com/malinoskj2/house-in-the-rain/blob/main/docs/deploying-to-aws.md#one-time-aws-setup)
holds every policy document; this is the order to apply them in from `home`.
Use `--profile rain-admin` and replace `111122223333` with the account ID.

1. **GitHub's OIDC provider**, once per account:

   ```sh
   aws iam create-open-id-connect-provider --profile rain-admin \
     --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
   ```

2. **The state bucket and secrets key**, as in
   [State bucket and secrets key](https://github.com/malinoskj2/house-in-the-rain/blob/main/docs/deploying-to-aws.md#state-bucket-and-secrets-key):
   a private, versioned, encrypted bucket
   `house-in-the-rain-pulumi-state-111122223333` with a policy denying
   requests without TLS, and a KMS key with alias
   `alias/house-in-the-rain-pulumi`.
3. **Three roles**, each trusting the OIDC provider for one GitHub environment
   of `malinoskj2/house-in-the-rain`, with a maximum session of at least an
   hour:

   | Role | Trusted `sub` | Permissions |
   | --- | --- | --- |
   | `house-in-the-rain-preview` | `repo:malinoskj2/house-in-the-rain:environment:production-preview` | read state, `kms:Decrypt`, refresh-only reads |
   | `house-in-the-rain-deploy` | `repo:malinoskj2/house-in-the-rain:environment:production` | state, `kms:Decrypt`, create and update, Pro approval denied |
   | `house-in-the-rain-publish` | `repo:malinoskj2/house-in-the-rain:environment:production` | `pulumi stack output publisherPolicy`, after the first apply |

   The trust policy also requires `aud` `sts.amazonaws.com`. Create each with
   `aws iam create-role --role-name NAME --assume-role-policy-document file://trust.json --max-session-duration 3600`
   and `aws iam put-role-policy --role-name NAME --policy-name NAME --policy-document file://policy.json`,
   writing the JSON files from the guide's documents into a private
   directory, not a repository. The publish role starts with no permissions
   until the bootstrap run prints its policy.
4. **The KMS key policy**: `kms:Decrypt` for the preview and deploy roles, and
   `kms:Encrypt`, `kms:GenerateDataKey` and `kms:Decrypt` for the
   administrator who runs `pulumi stack init`. With the default key policy,
   which lets IAM policies grant access, the roles' policies and
   `AdministratorAccess` already cover this.
5. **The `production` stack**, once. This reads only `infra/Pulumi.yaml` and
   doesn't run the program. Take it from a fresh clone of `main`, not from an
   agent's checkout:

   ```sh
   stage=$(mktemp -d "$HOME/.cache/rain-stack.XXXXXXXX")
   git clone --depth 1 https://github.com/malinoskj2/house-in-the-rain "$stage/source"
   cd "$stage/source/infra"
   export AWS_PROFILE=rain-admin PULUMI_HOME="$stage/pulumi-home"
   export PULUMI_BACKEND_URL='s3://house-in-the-rain-pulumi-state-111122223333/house-in-the-rain?region=us-east-1&awssdk=v2'
   pulumi login
   pulumi stack init production \
     --secrets-provider 'awskms://alias/house-in-the-rain-pulumi?region=us-east-1&awssdk=v2'
   grep -E '^(secretsprovider|encryptedkey):' Pulumi.production.yaml
   ```

   Copy the two values into the GitHub variables below, then
   `cd ~ && rm -rf "$stage"`.

## What the workflow needs in GitHub

The workflow uses no GitHub secrets: the role ARNs and stack settings are
variables, and nothing in them grants access on its own. In the repository's
settings:

- **Environments**: `production-preview`, limited to branch `main`, with
  variable `AWS_PREVIEW_ROLE_ARN`; `production`, limited to `main`, with you as
  a required reviewer and variables `AWS_DEPLOY_ROLE_ARN` and
  `AWS_PUBLISH_ROLE_ARN`.
- **Repository variables**: `AWS_ACCOUNT_ID`, `PULUMI_BACKEND_URL`,
  `PULUMI_SECRETS_PROVIDER`, `PULUMI_ENCRYPTED_KEY`, `SITE_LIVE` (`false`) and
  `SITE_PUBLISH_DNS` (`false`); later `SITE_PUBLIC_ORIGIN`, and when they apply
  `SITE_DOMAIN`, `ROUTE53_ZONE_ID`, `APPROVED_DISTRIBUTION_ARN`,
  `APPROVED_SUBSCRIPTION_ARN`, `WAF_OVERALL_LIMIT` and `WAF_MEDIA_LIMIT`.
- **Actions → General**: allow only actions pinned to a full commit SHA, with
  read-only default workflow permissions.
- **Rules**: protect `main` with required reviews and no force pushes.

[One-time GitHub setup](https://github.com/malinoskj2/house-in-the-rain/blob/main/docs/deploying-to-aws.md#one-time-github-setup)
gives each value.

## Checking the setup

```sh
aws sso login --sso-session rain
aws sts get-caller-identity --profile rain-readonly
aws iam list-open-id-connect-providers --profile rain-readonly
for role in preview deploy publish; do
  aws iam get-role --profile rain-readonly --role-name "house-in-the-rain-$role" \
    --query 'Role.[Arn,MaxSessionDuration,AssumeRolePolicyDocument.Statement[0].Condition]'
done
aws s3api get-bucket-versioning --profile rain-readonly \
  --bucket house-in-the-rain-pulumi-state-111122223333
aws kms describe-key --profile rain-readonly --region us-east-1 \
  --key-id alias/house-in-the-rain-pulumi --query KeyMetadata.KeyState

gh api repos/malinoskj2/house-in-the-rain/environments --jq '.environments[].name'
gh variable list --repo malinoskj2/house-in-the-rain
gh variable list --repo malinoskj2/house-in-the-rain --env production-preview
gh variable list --repo malinoskj2/house-in-the-rain --env production
```

Then the real proof: start the workflow in `preview` mode, which changes
nothing in AWS, and read the `preview` job's diff.

```sh
gh workflow run deploy-aws.yml --repo malinoskj2/house-in-the-rain --ref main -f mode=preview
gh run watch --repo malinoskj2/house-in-the-rain \
  "$(gh run list --repo malinoskj2/house-in-the-rain --workflow deploy-aws.yml --limit 1 --json databaseId --jq '.[0].databaseId')"
```

If AWS refuses a call, the job's log names the IAM action. Add it to the
narrowest statement of that role's policy in the House in the Rain repository
and to the role, together.

## Approving the Pro plan

After the bootstrap run, only you can approve the paid plan, since the
workflow's roles are denied it. Take the subscription ARN from the bootstrap
run's stack outputs, then follow
[owner approval](https://github.com/malinoskj2/house-in-the-rain/blob/main/infra/README.md#owner-approval-first-upload-and-activation):

```sh
plan='arn:aws:pricingplanmanager::111122223333:subscription:…'
aws pricing-plan-manager get-subscription --profile rain-readonly --region us-east-1 --arn "$plan"
aws pricing-plan-manager approve-paid-subscription --profile rain-admin --region us-east-1 \
  --arn "$plan" --if-match "$REVIEWED_ETAG"
```

`REVIEWED_ETAG` is the `eTag` from the `get-subscription` response you
reviewed. If `ReadOnlyAccess` doesn't cover `GetSubscription` yet, read it with
`rain-admin`. Repeat `get-subscription` until it reports `ACTIVE`, then
`aws sso logout`.
