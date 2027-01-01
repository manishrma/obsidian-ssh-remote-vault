# Releasing

## One-time setup

1. Check that `LICENSE` and the `author` and `authorUrl` in `manifest.json` show the name you want to publish under.
2. Create an empty public GitHub repository, for example `obsidian-ssh-remote-vault`.
3. Push this folder to it:

```bash
git init -b main
git add .
git commit -m "Initial commit"
git remote add origin git@github.com:<you>/obsidian-ssh-remote-vault.git
git push -u origin main
```

4. In the repository settings, under Actions > General > Workflow permissions, allow read and write permissions so the release workflow can publish releases.

## Every release

```bash
npm version patch      # or minor / major
git push --follow-tags
```

`npm version` updates `package.json`, runs `version-bump.mjs` to copy the number into `manifest.json` and `versions.json`, commits, and creates a tag with that exact number. Obsidian requires the tag to have no `v` prefix, and `.npmrc` makes sure of that.

Pushing the tag starts the Release workflow. It installs dependencies, lints, builds, runs the tests, checks that the tag equals the manifest version, and creates a GitHub release with `main.js`, `manifest.json` and `styles.css` attached.

## Listing in the community directory (first release only)

1. Make sure the repository root has `README.md`, `LICENSE` and `manifest.json`, and that at least one release exists with the three assets attached.
2. Sign in at https://community.obsidian.md with an Obsidian account.
3. Connect your GitHub account from the profile page. This is how ownership of the repository is verified.
4. Go to Plugins, choose New plugin, enter the repository URL, pick the owner, accept the developer policies, and submit.
5. Automated review runs on every release. Fix anything it reports, bump the version, and publish a new release.

After approval, new GitHub releases reach users automatically and are re-reviewed each time.
