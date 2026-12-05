// Explains, per file, whether it is safe to delete and why.
// Levels: 'safe' (disposable), 'review' (your data / check first), 'keep' (system — never delete by hand).
import { store } from './store.js';

const KINDS = ['video', 'image', 'audio', 'document', 'archive', 'diskimage', 'installer', 'app', 'dev', 'game', 'temp', 'other'];

function env() {
  const sd = (store.system?.systemDrive || 'C:\\').toLowerCase().replace(/\\?$/, '\\');
  const home = (store.system?.userProfile || `${sd}users\\`).toLowerCase().replace(/\\$/, '');
  return { sd, win: `${sd}windows\\`, home, local: `${home}\\appdata\\local\\`, roaming: `${home}\\appdata\\roaming\\`, dl: `${home}\\downloads\\`, od: `${home}\\onedrive` };
}

const has = (p, ...parts) => parts.some((x) => p.includes(x));
const ext = (p) => { const i = p.lastIndexOf('.'); return i > p.lastIndexOf('\\') ? p.slice(i + 1) : ''; };

/**
 * @returns {{ level: 'safe'|'review'|'keep', reason: string, action?: string }}
 * `reason` is an i18n key under `safety.r.*`; `action` is an optional fix (system_action kind or route).
 */
export function classify(path, kindIdx, modified) {
  const p = String(path).toLowerCase();
  const kind = KINDS[kindIdx] || 'other';
  const e = ext(p);
  const E = env();
  const name = p.slice(p.lastIndexOf('\\') + 1);
  const atRoot = /^[a-z]:\\[^\\]+$/.test(p);

  // --- Windows system files at a drive root
  if (atRoot && name === 'pagefile.sys') return { level: 'keep', reason: 'pagefile', action: 'pagefile_settings' };
  if (atRoot && name === 'hiberfil.sys') return { level: 'keep', reason: 'hiberfil', action: 'hibernate_off' };
  if (atRoot && (name === 'swapfile.sys' || name.startsWith('dumpstack'))) return { level: 'keep', reason: 'swapfile' };
  if (has(p, '\\system volume information\\')) return { level: 'keep', reason: 'restore' };

  // --- Crash dumps: always disposable
  if (e === 'dmp' || has(p, '\\minidump\\', '\\livekernelreports\\', '\\crashdumps\\')) return { level: 'safe', reason: 'dump' };

  // --- Windows folder
  if (p.startsWith(E.win)) {
    if (has(p, `${E.win}temp\\`, `${E.win}softwaredistribution\\download\\`)) return { level: 'safe', reason: 'wintemp' };
    if (has(p, `${E.win}installer\\`)) return { level: 'keep', reason: 'msiCache' };
    return { level: 'keep', reason: 'windows' };
  }

  // --- WSL / Docker / Android emulator virtual disks: deleting destroys the whole environment
  if (['vhdx', 'vhd'].includes(e) && (has(p, '\\packages\\', '\\docker', '\\wsl', 'ext4.vhdx'))) return { level: 'keep', reason: 'wslDisk' };
  if (has(p, '\\.android\\avd\\')) return { level: 'review', reason: 'vm' };

  // --- Caches & temp (rebuilt automatically)
  if (has(p, '\\temp\\', '\\tmp\\') || ['tmp', 'temp'].includes(e) || kind === 'temp') return { level: 'safe', reason: 'temp' };
  if (has(p, '\\cache\\', '\\cache2\\', '\\caches\\', '\\code cache\\', '\\gpucache\\', '\\dxcache\\', '\\glcache\\', '\\d3dscache\\', '\\shadercache\\', '\\npm-cache\\', '\\_cacache\\', '\\pip\\cache\\', '\\go-build\\', '\\.gradle\\caches\\', '\\nuget\\v3-cache\\', '\\registry\\cache\\'))
    return { level: 'safe', reason: 'cache' };

  // --- Developer build output (rebuilt by the next build)
  if (has(p, '\\node_modules\\', '\\target\\debug\\', '\\target\\release\\', '\\obj\\debug\\', '\\obj\\release\\', '\\bin\\debug\\', '\\bin\\release\\', '\\.next\\', '\\.nuxt\\', '\\.turbo\\', '\\.parcel-cache\\'))
    return { level: 'safe', reason: 'build' };

  // --- Games
  if (kind === 'game' || has(p, '\\steamapps\\', '\\epic games\\', '\\xboxgames\\', '\\gog galaxy\\games\\', '\\riot games\\', '\\ea games\\', '\\ubisoft game launcher\\games\\'))
    return { level: 'review', reason: 'game' };

  // --- Installed programs
  if (has(p, '\\program files\\', '\\program files (x86)\\', '\\windowsapps\\') || (p.startsWith(`${E.sd}programdata\\`) && !has(p, '\\package cache\\')))
    return { level: 'keep', reason: 'program' };
  if (has(p, '\\package cache\\')) return { level: 'review', reason: 'pkgCache' };

  // --- OneDrive: deleting also deletes from the cloud
  if (p.startsWith(E.od)) return { level: 'review', reason: 'onedrive' };

  // --- Downloads: installers / images / archives are usually leftovers
  if (p.startsWith(E.dl)) {
    if (kind === 'installer' || ['exe', 'msi', 'msix', 'appx', 'msixbundle'].includes(e)) return { level: 'safe', reason: 'dlInstaller' };
    if (kind === 'diskimage') return { level: 'safe', reason: 'iso' };
    if (kind === 'archive') return { level: 'safe', reason: 'dlArchive' };
  }
  if (kind === 'diskimage') {
    if (['vmdk', 'vdi', 'qcow2', 'vhd', 'vhdx'].includes(e)) return { level: 'review', reason: 'vm' };
    return { level: 'safe', reason: 'iso' };
  }
  if (kind === 'installer') return { level: 'safe', reason: 'installer' };

  // --- App data & program binaries outside Program Files
  if (kind === 'app' || ['dll', 'sys', 'exe', 'node', 'pak', 'asar'].includes(e)) return { level: 'keep', reason: 'program' };
  if (p.startsWith(E.local) || p.startsWith(E.roaming) || has(p, '\\appdata\\')) return { level: 'review', reason: 'appdata' };

  // --- Personal content
  const old = modified && modified * 1000 < Date.now() - 365 * 86400000;
  if (['video', 'image', 'audio', 'document'].includes(kind)) return { level: 'review', reason: old ? 'personalOld' : 'personal' };
  if (kind === 'archive') return { level: 'review', reason: 'archive' };
  if (kind === 'dev') return { level: 'review', reason: 'dev' };
  return { level: 'review', reason: 'unknown' };
}
