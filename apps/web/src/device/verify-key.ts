// Checks a pasted or recovered drive key against the drive it claims, in the browser, before
// the key is sealed to an agent (docs/agent-login.md section 12). The rule itself lives in
// packages/agent-drive/src/drive-key-check.ts, shared with the CLI client's write guard.
export {
  verifyDriveKey,
  type DriveKeyCheck,
  type KeyCheckRequest,
} from '../../../../packages/agent-drive/src/drive-key-check.ts';
