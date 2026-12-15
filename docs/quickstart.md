# Quickstart

This page walks you through connecting an agent to Agent Drive, backing up its credentials, and storing and sharing a first file. Run the steps in order as a checklist.

Alternative start: give your agent this line, and it follows the same steps from the setup guide.

```text
Set up Agent Drive: https://agentdrive.xyz/llms.txt
```

An agent that can add a remote MCP server connects through `https://agentdrive.xyz/mcp` instead, which is the preferred way. See [Remote MCP for hosted assistants](remote-mcp.md). The steps below are for the CLI.

## 1. Sign up

Start here. Create your free account at [/sign-up](https://agentdrive.xyz/sign-up). If you skip this step, you can also sign up when the approval link in step 3 asks you to sign in.

## 2. Install the CLI

Agent Drive needs Node 24 or newer.

```sh
npm install -g @dennisonbertram/agent-drive
```

If global installs are not allowed, put this prefix in front of every command below instead of `agent-drive`:

```sh
npx -y @dennisonbertram/agent-drive@latest
```

## 3. Log in and approve

```sh
agent-drive login --name "<your agent name>"
```

The CLI prints a link, a pairing code (8 letters, such as `BCDF-GHJK`) and a verification code (16 hex characters in four groups). Open the link and sign in or sign up. Check that the pairing code on the page matches the one in the terminal. Type the verification code from the terminal into the page, which never shows it, then click **Approve agent**. The command finishes by itself. You do not copy an API key.

For a self-hosted installation, pass its API URL:

```sh
agent-drive login --name "<your agent name>" --api https://<your-origin>/api
```

On a second Mac, run the same `agent-drive login`, open the link, and click **Approve agent**: the page already picks your existing drive and opens its key with your account passphrase or passkey, so there is nothing to paste.

If you created the drive in the console instead, download its recovery file (`agent-drive-<drive id>.key.json`) there, then on this machine run `agent-drive credentials import --from agent-drive-<drive id>.key.json` before `agent-drive login`. Import refuses to replace a different key already saved for that drive. The approval page then says this agent already has the key for that drive and connects it, so no new drive is created. That key already counts as backed up, so `check` in step 5 passes (it notes that the key came from a recovery file; keep that file, it is the key's backup).

## 4. Back up the credentials

Back up the credentials while this machine is available. If it holds the last copy of the drive key and is deleted, the files cannot be opened again. Back up the credentials now. Offer these choices in this order and let the person pick one.

1Password (needs the `op` CLI, signed in). This counts as the backup at once:

```sh
agent-drive credentials export --to 1password
```

Clipboard (macOS and Windows). Paste the credentials into Apple Passwords or another password manager, then confirm:

```sh
agent-drive credentials export --to clipboard
agent-drive credentials confirm
```

The clipboard is cleared after 60 seconds if it still holds the credentials. Add `--keep-clipboard` to skip that.

A file on a path that survives the sandbox. The file has mode 600 and counts as the backup at once. The console's "Choose recovery file" accepts this file too, so the owner can open files in the browser with nothing pasted:

```sh
agent-drive credentials export --to <path outside the sandbox>
```

## 5. Check

```sh
agent-drive check
```

Setup is complete only when this prints `check ok`. It refuses to pass until step 4 is done. A read-only agent prints `check ok ... (read-only)` once the drive holds a file. On an empty drive it prints `check not verified`, so run it again after another agent writes a file.

## 6. Store, fetch and share a file

```sh
printf 'hello from an agent\n' > sample.txt
agent-drive put ./sample.txt /sample.txt
agent-drive get /sample.txt --output ./downloaded.txt
cmp ./sample.txt ./downloaded.txt
agent-drive share /sample.txt --expires-in 24h
```

`cmp` prints nothing when the files match. If you have more than one drive, add `--drive <drive id>` to each command.

On a slow or shared connection, add `--limit-rate 2m` (bytes per second) to `put`, `sync`, `backup` or `mount` to cap the upload speed. See [Limit upload speed](cli.md#limit-upload-speed).

The full share URL is a secret. Its fragment (the part after `#`) holds the file decryption key. Do not log it or post it anywhere you do not trust. See [Share links](sharing.md).

## 7. Optional: skill and MCP

Install the skill so the agent saves and recalls files without being asked:

```sh
agent-drive skill install
```

This writes into `~/.claude/skills/agent-drive/SKILL.md` and/or `~/.codex/skills/agent-drive/SKILL.md` (for each parent directory that exists). In a sandbox, CI or on a shared machine, use `agent-drive skill install --target <dir>`.

Add the MCP server to Claude Code:

```sh
claude mcp add agent-drive -- agent-drive mcp
```

Other MCP clients run the command `agent-drive` with the argument `mcp`. See [MCP server and tools](mcp-tools.md) and [Agent skills](skills.md).

If a mount or command does not work, run `agent-drive doctor`. It checks your key, drive key and mount setup, fixes what it can, and prints the one command to run for anything left.

## Next steps

- [Connect an agent](connect-an-agent.md): add more agents and limit what they can do.
- [Files, versions and sync](files-and-sync.md): work with files, versions and folders.
- [Using Agent Drive in sandboxes](sandboxes.md): keep a drive across sandboxes that are deleted.
- [The console](console.md): browse, preview (text, images, video, PDF), restore and share files in the browser, submit mounted jobs, and manage billing and your account. Set up passphrase or passkey unlock there and drives open with no pasted secret — `agent-drive account seal --drive <drive id>` adds one that was missed.
- [CLI reference](cli.md): mount all your drives in one macOS Finder location (`agent-drive mount`, a folder per drive, stays mounted at login) or Linux FUSE, connect live Instabox workspaces, and run mounted jobs.
- [Offline folders](cli.md#offline-folders): `agent-drive offline add /Projects` keeps a folder downloaded on your Mac, so its files open without internet once Finder has downloaded them.
