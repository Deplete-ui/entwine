import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * API keys in the OS keychain, never in plaintext on disk.
 *
 *   macOS   Keychain via `security -i` (commands on stdin, so the secret never hits argv)
 *   Linux   Secret Service via `secret-tool` (secret on stdin)
 *   Windows Credential Manager via advapi32 CredRead/CredWrite from PowerShell (secret on stdin)
 *
 * Resolution order: an explicit env var (e.g. XAI_API_KEY) wins, then the keychain. If no
 * keychain is available, entwine refuses to store the key rather than fall back to a file.
 */
export const SERVICE = 'entwine';
const LEGACY_SERVICE = 'duet'; // LEGACY: where duet stored keys; moved to SERVICE when found
export const KEYS = { xai: 'XAI_API_KEY' };

const WIN_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class EntwineCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr cred);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL cred, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static string Read(string target) {
    IntPtr p; if (!CredReadW(target, 1, 0, out p)) return null;
    try { var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL)); return Marshal.PtrToStringUni(c.CredentialBlob, c.CredentialBlobSize / 2); }
    finally { CredFree(p); }
  }
  public static bool Write(string target, string user, string secret) {
    var bytes = Encoding.Unicode.GetBytes(secret);
    var c = new CREDENTIAL(); c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2;
    c.CredentialBlobSize = bytes.Length; c.CredentialBlob = Marshal.AllocHGlobal(bytes.Length);
    Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length);
    try { return CredWriteW(ref c, 0); } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string target) { return CredDeleteW(target, 1, 0); }
}
"@
$op = $args[0]; $target = $args[1]
if ($op -eq 'get') { $v = [EntwineCred]::Read($target); if ($v -eq $null) { exit 3 }; [Console]::Out.Write($v); exit 0 }
if ($op -eq 'set') { $s = [Console]::In.ReadToEnd(); if ([EntwineCred]::Write($target, 'entwine', $s)) { exit 0 } else { exit 1 } }
if ($op -eq 'delete') { if ([EntwineCred]::Delete($target)) { exit 0 } else { exit 3 } }
exit 2
`;

/** `security -i` command-line quoting: double quotes, with \ and " escaped. */
const macQuote = (s) => `"${String(s).replace(/[\\"]/g, (m) => `\\${m}`)}"`;

export function backendFor(platform = process.platform) {
  if (platform === 'darwin') return 'macos-keychain';
  if (platform === 'win32') return 'windows-credential-manager';
  return 'linux-secret-service';
}

export class Keychain {
  constructor({ platform = process.platform, run = defaultRun } = {}) {
    this.platform = platform;
    this.backend = backendFor(platform);
    this.run = run; // (cmd, args, input) -> { status, stdout, stderr, error }; injectable for tests
  }



  #win(op, name, input, service = SERVICE) {
    const file = path.join(os.tmpdir(), `entwine-cred-${process.pid}.ps1`);
    fs.writeFileSync(file, WIN_SCRIPT); // code only, never the secret
    try {
      return this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, op, `${service}:${name}`], input);
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  /** Is a usable backend installed? Returns null if yes, else a human-readable reason. */
  unavailable() {
    const probe = {
      'macos-keychain': () => this.run('security', ['help'], ''),
      'linux-secret-service': () => this.run('secret-tool', ['--version'], ''),
      'windows-credential-manager': () => this.run('powershell.exe', ['-NoProfile', '-Command', 'exit 0'], ''),
    }[this.backend]();
    if (probe.error?.code === 'ENOENT') {
      return {
        'macos-keychain': '`security` not found',
        'linux-secret-service': '`secret-tool` not found (install libsecret-tools, and run a keyring such as gnome-keyring or KeePassXC)',
        'windows-credential-manager': '`powershell.exe` not found',
      }[this.backend];
    }
    return null;
  }

  /** The stored key; one stored under LEGACY_SERVICE is moved here the first time it is read (copied, checked, then the old entry removed). */
  get(name) {
    const v = this.#get(name, SERVICE);
    if (v) return v;
    const old = this.#get(name, LEGACY_SERVICE);
    if (!old) return null;
    try {
      this.#set(name, old, SERVICE);
      if (this.#get(name, SERVICE) === old) this.#delete(name, LEGACY_SERVICE);
      else this.#delete(name, SERVICE); // a copy that reads back wrong must not hide the old one
    } catch { /* not moved: it is read from the old entry again next time */ }
    return old;
  }

  #get(name, service) {
    let r;
    if (this.backend === 'macos-keychain') r = this.run('security', ['find-generic-password', '-s', service, '-a', name, '-w'], '');
    else if (this.backend === 'linux-secret-service') r = this.run('secret-tool', ['lookup', 'service', service, 'account', name], '');
    else r = this.#win('get', name, '', service);
    if (r.error || r.status !== 0) return null;
    const v = r.stdout.replace(/\r?\n$/, '');
    return v || null;
  }

  /** Store the key; an old copy under LEGACY_SERVICE is removed, so it can never come back over this one. */
  set(name, secret) {
    this.#set(name, secret, SERVICE);
    this.#delete(name, LEGACY_SERVICE);
    return true;
  }

  #set(name, secret, service) {
    if (!secret || /[\r\n]/.test(secret)) throw new Error('refusing to store an empty or multi-line secret');
    let r;
    if (this.backend === 'macos-keychain') {
      r = this.run('security', ['-i'], `add-generic-password -U -s ${macQuote(service)} -a ${macQuote(name)} -l ${macQuote(`entwine ${name} API key`)} -w ${macQuote(secret)}\n`);
    } else if (this.backend === 'linux-secret-service') {
      r = this.run('secret-tool', ['store', `--label=entwine ${name} API key`, 'service', service, 'account', name], secret);
    } else {
      r = this.#win('set', name, secret, service);
    }
    if (r.error || r.status !== 0) throw new Error(`could not store the key in the ${this.backend}: ${(r.stderr || r.error?.message || `exit ${r.status}`).toString().trim().slice(0, 300)}`);
    return true;
  }

  /** Remove the key, and any copy left under LEGACY_SERVICE. */
  delete(name) {
    const now = this.#delete(name, SERVICE);
    return this.#delete(name, LEGACY_SERVICE) || now;
  }

  #delete(name, service) {
    let r;
    if (this.backend === 'macos-keychain') r = this.run('security', ['delete-generic-password', '-s', service, '-a', name], '');
    else if (this.backend === 'linux-secret-service') r = this.run('secret-tool', ['clear', 'service', service, 'account', name], '');
    else r = this.#win('delete', name, '', service);
    return !r.error && r.status === 0;
  }
}

function defaultRun(cmd, args, input) {
  return spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 30_000, windowsHide: true });
}

/**
 * Resolve a provider key: an explicit env var wins (the documented override), then the keychain.
 * Returns { value, source } where source is 'env' | 'keychain' | null.
 */
export function resolveKey(name, { env = process.env, keychain = new Keychain() } = {}) {
  const envName = KEYS[name];
  if (env[envName]) return { value: env[envName], source: 'env' };
  try {
    const v = keychain.get(name);
    if (v) return { value: v, source: 'keychain' };
  } catch { /* fall through */ }
  return { value: null, source: null };
}

/** Find plaintext keys sitting in common dotfiles, so `entwine doctor` can tell the user. */
export function findPlaintextKeys({ home = os.homedir(), cwd = process.cwd() } = {}) {
  const candidates = ['.env', '.env.local', '.entwinerc', '.duetrc' /* LEGACY */].map((f) => path.join(cwd, f))
    .concat(['.bashrc', '.zshrc', '.profile', '.bash_profile', '.config/fish/config.fish'].map((f) => path.join(home, f)));
  const hits = [];
  for (const f of candidates) {
    try {
      if (/^\s*(export\s+)?XAI_API_KEY\s*=\s*['"]?xai-/m.test(fs.readFileSync(f, 'utf8'))) hits.push(f);
    } catch { /* not there */ }
  }
  return hits;
}
