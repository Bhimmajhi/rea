# REA local web app

A responsive, installable PWA-style interface for REA's existing local JavaScript/Electron analysis.

## Run

From the repository root:

```sh
node scripts/rea-web.mjs
```

Open the `http://127.0.0.1:<port>/` address printed in the terminal. The server binds only to loopback and the browser UI accepts same-origin requests. Press **Ctrl-C** to stop it.

## What it does

- Analyze an extracted JavaScript/Electron app folder using an absolute local path.
- Upload a local `.asar` archive of up to 250 MiB.
- Show analysis progress and summarize modules, parsed files, findings, and preload entrypoints.
- Show or copy returned Evidence JSON.

Uploaded archives are stored in a private temporary directory and removed when analysis finishes or fails. The interface does not expose REA over the LAN or add an external AI/model provider.
