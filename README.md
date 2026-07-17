# pi-swair-bundle

Swair's curated [Pi](https://pi.dev) extension bundle. Install one package to get the complete extension set on a new machine.

## Included resources

| Resource | Source |
| --- | --- |
| `pi-comview` | Pinned public GitHub source archive from `swairshah/pi-comview` |
| `pi-btw` | npm extension plus vendored upstream skill (the 0.4.1 npm tarball omits its declared `skills/` directory) |
| `pi-web-access` | npm dependency, including its skills |
| `pi-canvas` | Vendored from the local `pi-canvas` project |
| `pi-magazine` | Vendored from the local `pi-magazine` project |
| `split-fork.ts` | Vendored personal extension |
| `session-breakdown.ts` | Vendored personal extension |

`pi-cc` is intentionally not included yet.

## Install

```bash
pi install git:github.com/swairshah/pi-swair-bundle
```

Pi clones the bundle, installs its runtime dependencies, and loads every resource declared in `package.json`.

If any included package or loose extension is already configured separately, remove or disable that copy to avoid duplicate tools and commands.

## Update

```bash
pi update git:github.com/swairshah/pi-swair-bundle
# or update every configured Pi package
pi update --extensions
```

The committed `package-lock.json` keeps all machines on the same dependency revisions. Update dependencies in this repository, test them, and commit the new lockfile before updating other machines.

The `pi-btw` extension is byte-for-byte identical to npm `pi-btw@0.4.1`. Its upstream repository contains a skill that the npm package accidentally excludes via its `files` list, so the bundle vendors that skill with its MIT license.

## Development

Install dependencies and validate all declared resources:

```bash
npm install
npm test
```

Refresh the vendored sources from sibling projects and the current global Pi extension directory:

```bash
npm run sync:local
```

The sync script reads these defaults:

- `../pi-canvas`
- `../pi-magazine`
- `~/.pi/agent/extensions/{split-fork.ts,session-breakdown.ts}`

Override them with `PI_CANVAS_SOURCE`, `PI_MAGAZINE_SOURCE`, or `PI_EXTENSIONS_SOURCE`.

## Adding another managed package

1. Add it under `dependencies` in `package.json`.
2. Add its declared extension, skill, prompt, or theme paths under the bundle's `pi` manifest using `./node_modules/<package>/...` paths.
3. Run `npm install && npm test`.
4. Commit `package.json` and `package-lock.json`.
