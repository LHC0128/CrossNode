import * as fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import { releaseRuntimeLease } from './runtime-lease.ts';
import { samePlatformPath, scanWindowsRuntimeProcesses, windowsPrivateAclCheckMany } from './windows-control-platform.ts';

export interface RemoteRuntimeRecoveryInput {
  provider: string;
  runtime_directory: string;
  dsh_home?: string;
}
export interface RemoteRuntimeRecoveryResult {
  stopped: boolean;
  reason: string;
  lease_released?: boolean;
}
const missing = (error: unknown) => ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const accessDenied = (error: unknown) => ['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException)?.code ?? '');
const samePath = (left: unknown, right: string) => typeof left === 'string' && samePlatformPath(left, right);
const NON_DUMPABLE_SYSTEM_BINARIES = new Set([
  'sshd',
  'sshd-session',
  'sshd-auth',
  'ssh-agent',
  'gpg-agent',
  'scdaemon',
  'keyboxd',
  'dirmngr',
  'gnome-keyring-daemon',
  'dbus-daemon',
  'dbus-broker',
  'polkit-agent-helper-1',
  'sudo',
  'su',
  'login',
  'fusermount',
  'fusermount3',
  'newuidmap',
  'newgidmap',
  'bwrap',
  'slirp4netns',
  'passt',
  'pasta',
  'chrome-sandbox',
]);
const SYSTEM_BINARY_PREFIXES = ['/usr/', '/bin/', '/sbin/', '/lib/', '/lib64/'];

/** On modern Linux (OpenSSH 9.8+, systemd --user, ssh-agent), session daemons
 * belonging to the SSH login user run with PR_SET_DUMPABLE=0 or setgid, so
 * /proc/<pid>/cmdline is readable while readlink(/proc/<pid>/cwd) returns EACCES.
 * Only skip cwd EACCES for these known non-provider OS daemons after confirming
 * their cmdline does not reference this runtime. */
function isNonDumpableLinuxSessionDaemon(command: string): boolean {
  const parts = command.split('\0').filter(Boolean);
  const argv0 = (parts[0] ?? '').trim();
  if (!argv0) return false;
  if (argv0 === '(sd-pam)') return true;
  if (/^(?:sshd|sshd-session|sshd-auth)(?::|\s|$)/.test(argv0)) return true;
  const base = path.posix.basename(argv0);
  const isSystemPath = SYSTEM_BINARY_PREFIXES.some((prefix) => argv0.startsWith(prefix));
  if (base === 'systemd' && isSystemPath && parts.includes('--user')) return true;
  return NON_DUMPABLE_SYSTEM_BINARIES.has(base) && (isSystemPath || !argv0.includes('/'));
}

export function matchesExecutionUser(expected: unknown, actual: string, platform: string = process.platform): boolean {
  if (typeof expected !== 'string' || !expected || !actual) return false;
  if (platform !== 'win32') return expected === actual;
  const lower = actual.toLowerCase();
  if (expected.toLowerCase() === lower) return true;
  return expected.includes('\\') && expected.split('\\').at(-1)?.toLowerCase() === lower;
}

/** Arguments and working directories remain inside this process; only a count
 * of matches crosses the SSH boundary. Foreign-user /proc entries are skipped
 * by their directory UID before reading their restricted cmdline/cwd. */
export async function scanLinuxRuntimeProcesses(input: RemoteRuntimeRecoveryInput, options: {
  uid: number; selfPid: number; procRoot?: string;
  io?: Pick<typeof fs, 'readdir' | 'stat' | 'readFile' | 'readlink'> & Partial<Pick<typeof fs, 'lstat'>>;
}): Promise<boolean> {
  const io = options.io ?? fs, procRoot = options.procRoot ?? '/proc';
  const bootstrap = path.join(input.runtime_directory, 'runtime-bootstrap.json');
  for (const name of await io.readdir(procRoot)) {
    if (!/^\d+$/.test(String(name)) || Number(name) === options.selfPid) continue;
    const directory = path.join(procRoot, String(name));
    try {
      if ((await io.stat(directory)).uid !== options.uid) continue;
      const command = await io.readFile(path.join(directory, 'cmdline'), 'utf8');
      // An empty command line is an exited/zombie process or a kernel thread,
      // not a live userspace runtime waiting to execute another instruction.
      if (!command.length) continue;
      if (command.includes(bootstrap) || (input.dsh_home && command.includes(input.dsh_home))) return true;
      const cwdPath = path.join(directory, 'cwd');
      let cwd: string;
      try {
        cwd = await io.readlink(cwdPath);
      } catch (cwdError) {
        // Non-dumpable system daemons that dropped privileges from root (such as
        // `sshd: <user>@notty`, `sshd-session`, `systemd --user`, and `(sd-pam)`)
        // expose `/proc/<pid>` under the target UID while Linux `task_dump_owner`
        // keeps `/proc/<pid>/cwd` unreadable (`EACCES`). Their cmdline was already
        // checked above; tolerate `EACCES` only for known non-dumpable OS session
        // daemons or when `lstat` confirms a foreign UID on `/proc/<pid>/cwd`.
        if (accessDenied(cwdError)) {
          if (isNonDumpableLinuxSessionDaemon(command)) continue;
          if (io.lstat) {
            const cwdStat = await io.lstat(cwdPath);
            if (cwdStat.uid !== options.uid) continue;
          }
        }
        throw cwdError;
      }
      if (samePath(cwd, input.runtime_directory) || cwd.startsWith(input.runtime_directory + path.sep)) return true;
    } catch (error) {
      if (missing(error)) {
        // A process may exit between enumeration and readlink. Do not turn a
        // permission error or a still-live unreadable process into absence.
        try { await io.stat(directory); } catch (again) { if (missing(again)) continue; }
      }
      throw error;
    }
  }
  return false;
}

async function readRecord(file: string, optional = false, maxBytes = 8192) {
  const stat = await fs.lstat(file).catch(error => {
    if (optional && missing(error)) return null;
    throw error;
  });
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maxBytes)
    throw new Error('Invalid recovery record.');
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

/** Confirm a stopped remote worker under the authenticated execution user.
 * This resumes neither a model nor its old input. An exact DSH lease can be
 * removed only after both bootstrap binding and process absence are verified. */
export async function probeRemoteRuntimeStopped(input: RemoteRuntimeRecoveryInput, options: {
  platform?: string; uid?: number; scan?: (input: RemoteRuntimeRecoveryInput) => Promise<boolean>;
} = {}): Promise<RemoteRuntimeRecoveryResult> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'linux' && platform !== 'win32')
    return {stopped:false,reason:'REMOTE_PLATFORM_UNSUPPORTED'};
  try {
    if (!['dsh','claude','codex','antigravity','minimax','zcode','grok','qoder'].includes(input.provider) || !path.isAbsolute(input.runtime_directory) ||
        (input.dsh_home !== undefined && !path.isAbsolute(input.dsh_home))) throw new Error('Invalid binding.');
    const uid = platform === 'linux' ? (options.uid ?? process.getuid?.()) : 0;
    if (uid === undefined) throw new Error('Execution user unavailable.');
    const directory = await fs.lstat(input.runtime_directory);
    if (!directory.isDirectory() || directory.isSymbolicLink() || (platform === 'linux' && directory.uid !== uid))
      throw new Error('Runtime directory is not owned by this execution user.');
    const bootstrapFile = path.join(input.runtime_directory, 'runtime-bootstrap.json');
    const ownerFile = path.join(input.runtime_directory, 'runtime-durable-owner.json');
    let checkedWindowsOwnerAcl = false;
    if (platform === 'win32') {
      const aclPaths = [input.runtime_directory];
      const bootstrapStat = await fs.lstat(bootstrapFile);
      if (!bootstrapStat.isFile() || bootstrapStat.isSymbolicLink() || bootstrapStat.nlink !== 1 || bootstrapStat.size > 8192)
        throw new Error('Invalid recovery record.');
      aclPaths.push(bootstrapFile);
      const ownerStat = await fs.lstat(ownerFile).catch(error => {
        if (missing(error)) return null;
        throw error;
      });
      if (ownerStat) {
        if (!ownerStat.isFile() || ownerStat.isSymbolicLink() || ownerStat.nlink !== 1 || ownerStat.size > 8192)
          throw new Error('Invalid recovery record.');
        aclPaths.push(ownerFile);
        checkedWindowsOwnerAcl = true;
      }
      if (!windowsPrivateAclCheckMany(aclPaths))
        throw new Error('Runtime directory is not owned by this execution user.');
    }
    const bootstrap = await readRecord(bootstrapFile);
    const durable=bootstrap?.durable===true;
    if (bootstrap?.protocol_version !== 3 || (durable?bootstrap.parent_stdin!==false:bootstrap.parent_stdin!==true) ||
        !samePath(bootstrap.runtime_directory,input.runtime_directory) || !/^[a-f0-9]{48}$/.test(bootstrap.control_lease))
      throw new Error('Invalid runtime bootstrap.');
    if(durable){
      if(platform==='win32'&&!checkedWindowsOwnerAcl)
        throw new Error('Durable runtime owner file is not private.');
      const owner=await readRecord(ownerFile);
      if(owner?.version!==1||owner.lease_sha256!==createHash('sha256').update(bootstrap.control_lease).digest('hex')||
        !['running','closed'].includes(owner.state)||!Number.isSafeInteger(owner.pid)||owner.pid<1)
        throw new Error('Durable runtime ownership changed.');
      if(process.platform==='linux')for(const name of ['runtime-bootstrap.json','runtime-durable-owner.json']){
        const stat=await fs.lstat(path.join(input.runtime_directory,name));
        if(stat.uid!==uid||(stat.mode&0o077))throw new Error('Durable runtime owner file is not private.');
      }
    }
    const commandFile=path.join(input.runtime_directory,'runtime-command-'+bootstrap.control_lease+'.json');
    if (!samePath(bootstrap.command_file,commandFile)) throw new Error('Runtime inbox binding changed.');
    const command=await readRecord(commandFile,true,64*1024*1024);
    // Normal cleanup may already have removed the old inbox. If still present,
    // it must belong to this exact bootstrap and provider, never another run.
    if (command && (command.input?.provider!==input.provider || command.input?.dsh_lease_id!==bootstrap.control_lease ||
        (input.provider==='dsh' && !samePath(command.input?.runtime?.dsh?.home,input.dsh_home??''))))
      throw new Error('Runtime command binding changed.');
    const scan=options.scan ?? (value=>platform==='win32'
      ?scanWindowsRuntimeProcesses(value,process.pid)
      :scanLinuxRuntimeProcesses(value,{uid,selfPid:process.pid}));
    if(await scan(input))return{stopped:false,reason:'RUNTIME_STILL_RUNNING'};
    let released=false;
    if(input.provider==='dsh') {
      if(!input.dsh_home)throw new Error('Missing DSH home binding.');
      released=await releaseRuntimeLease({home:input.dsh_home,leaseId:bootstrap.control_lease,
        marker:'crossnode-dsh-controlled-home-v1\n'});
      if(await fs.lstat(path.join(input.dsh_home,'.crossnode-running')).then(()=>true,error=>{
        if(missing(error))return false;throw error;
      }))
        return{stopped:false,reason:'RUNTIME_HOME_IN_USE',lease_released:released};
    }
    return{stopped:true,reason:'OWNED_RUNTIME_STOPPED',lease_released:released};
  } catch { return{stopped:false,reason:'REMOTE_RUNTIME_UNCONFIRMED'}; }
}
