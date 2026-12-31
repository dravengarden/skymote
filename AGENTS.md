# skymote

- The design is `docs/design.md`. Change it when a test proves it wrong. `docs/architecture.md` describes what is built; change it with the code.
- `spike/` is throwaway code for stage 0. Nothing may import it later.
- `README.md` is the entry for people who do not know Skymote; details belong into `docs/`. `site/` is the website: plain files, no build, no
  requests to other hosts. Both show a real run. Never invent output or numbers for them.
  `site/zh/` says the same as `site/`: change both, `test/site.test.ts` compares them.
- A release: raise the version in `packages/skymote/package.json` and `nix/command.nix`, then push the tag `v<version>`. A new acp-cli goes into
  `nix/acp-cli.json`. Workflows name actions by commit, because a tag can be moved.
- Run everything in the dev shell: `nix develop -c <command>`.
- Cloudflare: use the wrangler profile `draven` only. Temporary resources are named `skymote-spike-*`.
  `skymote`, `skymote-script*` and the bucket `skymote-skills` are the live deployment. Deploy only with `skymote apply`.
- Never commit secrets, tokens, tunnel credentials or account ids.
- `nix develop -c npm run check` must pass before a commit to `main`.
- Clear every timer. A pending one keeps a Durable Object awake and billed; use `withDeadline()`.
- Every function a script can call must react to its abort signal and be safe to repeat.
- New SQL goes into the `SQL` object of its module, where a test checks that it does not scan a table.
- Test hooks and the scripted model live in `packages/skymote/test/worker/` and are never deployed.
