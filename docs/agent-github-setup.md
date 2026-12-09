# Setting up the bots' GitHub Apps

A one-time job for the owner, about 20 minutes. Everything runs on `home` itself, never in a
sandbox, because GitHub hands back each App's private key during creation. The keys go
straight into `secret` and are never written to disk. How the broker then uses them is in
[agent-github.md](agent-github.md).

## 1. Before you start

1. Have Tohru land the branch that adds `agentBroker.github`. Until the Apps exist the
   broker runs and refuses everything with a pointer to this page.
2. Run `secret unlock` if the secret store is locked.
3. Create a **private** repository `malinoskj2/agent-evidence` with a README, so it has a
   default branch. Elma's and Lucoa's screenshots and logs go there.

## 2. Create the five Apps

1. In a terminal on `home`, run `sudo -v`, `secret unlock`, then
   `agent-github-setup --owner-id <your GitHub user ID>` (from
   `gh api user --jq .id`). It serves <http://127.0.0.1:8099/> and records progress in
   `~/.local/state/agent-github-setup/apps.json`, so you can stop and resume. It refuses to
   store a key unless the App GitHub created is private, owned by that user ID, and has
   exactly its manifest's permissions and no events. A bot whose key is already stored gets
   no button; restart with `--rotate` to replace its App.
2. Open that page in Firefox on `home`. For each bot (Tohru, Kanna, Elma, Lucoa, Chad):
   1. Click **Create &lt;bot&gt;-bot** (Chad's is **chad-bot1**). GitHub shows the new App's form, already filled in
      from its manifest: private, no webhook, only the permissions in the table in
      [agent-github.md](agent-github.md#the-apps).
   2. Click **Create GitHub App for malinoskj2**. If GitHub says the name is taken, stop
      and tell Tohru: the slug lives in `pkgs/agent-github/manifests/` and the Nix config.
   3. GitHub returns to the setup page, which stores the key as `github-app-<bot>-key` and
      shows an **install it** link. If `secret` fails, the page keeps the key in memory and
      offers a link to store it again once you've fixed the cause.
   4. Follow **install it**, choose **Only select repositories**, and pick the repositories
      that bot works on (the pilot: `malinoskj2/social-hub`). For **Tohru**, also pick
      `malinoskj2/agent-evidence`: the broker writes evidence with Tohru's App. Click
      **Install**.
   5. GitHub returns to the setup page again, which checks the installation belongs to that
      App and records its ID. If you restarted the helper in between, it can't check, so
      take the ID from the address of the installation's page
      (`github.com/settings/installations/<id>`) and put it in the Nix yourself.
3. Open <http://127.0.0.1:8099/nix>. It shows the Nix with your user ID and every App's
   IDs. Stop the helper with Ctrl-C.

### Adopting an App you created by hand

If you created a bot's App on github.com yourself instead of with the button, the helper can
adopt it:

1. On the App's settings page, note the **App ID** and click **Generate a private key**.
2. Run `agent-github-setup --owner-id <your user ID> --import <bot> --app-id <App ID> --key-file <downloaded .pem>`.
   It checks the App with that key the same way as a created one: private, owned by you,
   exactly the bot's manifest permissions and no events. If anything differs it stores
   nothing and lists what to change on the settings page; change it and run the command
   again. An App whose name differs from the manifest's is fine: its real slug goes into
   `apps.json` and the Nix.
3. On success the key is stored as `github-app-<bot>-key`. Delete the downloaded `.pem`.
   If the App is already installed on your account, the installation is recorded at
   once. Otherwise open <http://127.0.0.1:8099/>, follow **install it**, then **record
   the installation**. Pass `--rotate` if that bot's key is already stored.

## 3. Configure and land

1. Paste the snippet over `agentBroker.github` in `hosts/home/configuration.nix`, keeping
   `evidence.repo`, and give each bot its repositories:

   ```nix
   agentBroker.github = {
     enable = true;
     ownerUserId = 1234567;
     evidence.repo = "malinoskj2/agent-evidence";
     bots = {
       tohru = { appId = 1; installationId = 11; botUserId = 101; repos = [ "malinoskj2/social-hub" ]; };
       # kanna, elma, lucoa, chad likewise
     };
   };
   ```

2. Ask Tohru to land it. The switch declares the five `github-app-<bot>-key` secrets; run
   `secret apply` afterwards if `secret list` shows any of them not deployed.
3. Check each bot:

   ```sh
   cd ~/.orca/bots/kanna && ghbot whoami          # configured: true, the right repos
   ghbot gh pr list -R malinoskj2/social-hub      # works with a read-only token
   ```

## 4. Opt each repository in

The bots use the GitHub flow only on a repository whose clone on `home` opts in; every other
repository stays on the local flow, even with the Apps installed on it. For each one:

1. Declare its main clone (not a linked worktree) in the Nix and have Tohru land it:

   ```nix
   agentBroker.github.clones."malinoskj2/social-hub" = "/home/jesse/projects/social-hub";
   ```

2. In that clone, on `home`:

   ```sh
   git config --local agent.github true
   ghbot status --repo malinoskj2/social-hub      # GitHub flow enabled
   ```

To opt out, run `git config --local --unset agent.github` (or set it to `false`) in the
clone; the next write is refused and the bots go back to the local flow. Open pull requests
stay on GitHub for you to close or merge. Remove the `clones` entry too when the repository
leaves the GitHub flow for good. The setting is never committed, so a fresh clone starts
opted out.

## 5. Protect each repository

For each repository the bots work on, in **Settings → Rules → Rulesets → New branch
ruleset**:

- **Enforcement**: Active. **Target**: the default branch.
- **Bypass list**: none of the Apps, ever. With no bypass at all, your own pull requests
  can't merge either, since you can't approve them; if you want to land your own work, add
  **Repository admin** with **For pull requests only**.
- **Restrict deletions** and **Block force pushes**.
- **Require linear history**.
- **Require a pull request before merging**: 1 required approval, **Dismiss stale pull
  request approvals when new commits are pushed**, **Require approval of the most recent
  reviewable push**.
- **Require status checks to pass**: `kanna/review` with **kanna-bot** as its source;
  `ci` (GitHub Actions) once the repository has that workflow; `elma/test` with
  **elma-bot** for user-facing repositories.

Give the broker the same list, binding every check that isn't a bot's own to the App it must
come from, or Tohru's merges fail closed:

```nix
agentBroker.github.requiredChecks = [
  "kanna/review"
  { name = "ci"; appId = 15368; } # GitHub Actions
];
```

Also in **Settings → Actions → General**: under fork pull request workflows choose
**Require approval for all external contributors**, and leave **Allow GitHub Actions to
create and approve pull requests** off.

For a public repository, also set **Settings → Moderation options → Interaction limits** to
collaborators only for six months, with a reminder to renew it.

The `ci` workflow file has to come from you: no App can push `.github/workflows/`.

## 6. Turn on the inbox

Create the five hourly inbox automations with the loop in
[agent-github.md](agent-github.md#the-hourly-automations). After the first hour, check that
`orca automations runs --id <id>` shows runs or `skipped_precheck`, not errors.

## Rotating or removing a key

To replace a key, generate a new private key on the App's settings page, then
`secret rotate github-app-<bot>-key --file <pem>`, `secret apply`, delete the downloaded
`.pem`, and delete the old key on GitHub. To retire a bot's App, uninstall and delete it on GitHub, then remove its IDs from
the Nix configuration and `secret remove github-app-<bot>-key`.
