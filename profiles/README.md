# dsh profile overlays

Two patch-list overlays (a top-level YAML array of Loader patch entries) that bring LifeMesh into a dsh
profile. The suite itself is one package, `@lifemesh/dsh-health-suite`; nothing else needs installing.

| File | For | What it does |
| :-- | :-- | :-- |
| [`lifemesh.patch.yml`](./lifemesh.patch.yml) | `dsh web` (or any profile with a web server) | inserts the suite row: all eight plugins, the `/api/lifemesh/*` routes, the `/lifemesh/` app and the sidebar entry |
| [`lifemesh-cli.patch.yml`](./lifemesh-cli.patch.yml) | the one-shot `headless` profile | mounts the suite without the UI, disables the stock one-shot rows (`headless-startup`, `headless-runner`) and inserts the `dsh health …` dispatcher, which mounts the shipped one-shot driver itself when there is a task |

## Web

```sh
dsh plugin --profile web add @lifemesh/dsh-health-suite      # or a local checkout / tarball
dsh --profile web --patch profiles/lifemesh.patch.yml         # try it once
cp profiles/lifemesh.patch.yml "$DSH_HOME/profiles/web/cordis.patch.yml"   # keep it
dsh web
```

The LifeMesh row appears in the sidebar; the vault is created on first use and lives in
`$DSH_HOME/lifemesh` (override with `LIFEMESH_DATA_DIR`).

## Command line

```sh
dsh --profile lifemesh-cli --from-default-profile headless
dsh plugin --profile lifemesh-cli add @lifemesh/dsh-health-suite @lifemesh/dsh-health-cli
cp profiles/lifemesh-cli.patch.yml "$DSH_HOME/profiles/lifemesh-cli/cordis.patch.yml"
dsh --profile lifemesh-cli health --help
```

The standalone binary needs none of this: `dsh-health <command>` (from `@lifemesh/dsh-health-cli`) boots the
suite by itself.

Why both stock rows are disabled: dsh audits the plugin tree at boot and refuses to start while an enabled row is
still waiting for a service. The stock driver waits for a `headlessStartup` task that a `health` command never
produces (and that a `copilot` question only produces once the vault is open), so the row would fail every
`health` invocation. With the rows disabled the tree settles for every command line, and the LifeMesh startup
plugin mounts the same driver as a child plugin only when there is a task.

Every invocation is a fresh process, so the vault starts locked each time: commands that need it open take the
passphrase with `--passphrase-stdin` (see the [CLI README](../packages/dsh-health-cli/README.md)).

## Isolated check

`node scripts/dsh-isolated.mjs` does the above in a throwaway `DSH_HOME` (packages linked from the checkout,
nothing written to your own dsh home) and verifies routes, the served app, the sidebar entry in a real
browser, and the `dsh health` commands. It never modifies an existing profile.
