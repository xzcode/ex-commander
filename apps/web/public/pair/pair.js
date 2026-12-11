(() => {
  const raw = decodeURIComponent(location.hash.slice(1));
  const valid = /^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/.test(raw);
  document.getElementById('missing').hidden = valid;
  document.getElementById('steps').hidden = !valid;
  if (!valid) return;
  const origin = location.origin;
  document.getElementById('invite').textContent = raw;
  const unix = 'curl -fsSLo rcm-bootstrap.sh ' + origin + '/agent/bootstrap.sh && bash rcm-bootstrap.sh ' + origin;
  const windows = "& ([scriptblock]::Create((irm -ErrorAction Stop '" + origin + "/agent/bootstrap.ps1'))) -ControllerUrl '" + origin + "'";
  const rootOnce = "sudo bash -c 'set -euo pipefail; f=$(mktemp /tmp/rcm-root.XXXXXXXX); trap \"rm -f -- $f\" EXIT; curl -fsSLo \"$f\" " + origin + "/agent/bootstrap.sh; bash \"$f\" " + origin + " --linux-root-once'";
  let current = 'unix';
  const command = document.getElementById('command');
  const render = () => {
    command.textContent = current === 'unix' ? unix : current === 'linux-root-once' ? rootOnce : windows;
    document.getElementById('rootOnceWarning').hidden = current !== 'linux-root-once';
  };
  render();
  for (const [id,mode] of [['unixBtn','unix'],['linuxRootOnceBtn','linux-root-once'],['windowsBtn','windows']]) {
    document.getElementById(id).addEventListener('click', () => {
      current = mode; document.getElementById('unixBtn').classList.toggle('selected',current==='unix');
      document.getElementById('linuxRootOnceBtn').classList.toggle('selected',current==='linux-root-once');
      document.getElementById('windowsBtn').classList.toggle('selected',current==='windows'); render();
    });
  }
  async function copy(text, button) {
    try { await navigator.clipboard.writeText(text); button.textContent = '已复制'; }
    catch { button.textContent = '复制失败，请手动选择文本'; }
  }
  let startupOS = 'macos';
  const startupCommand = action => startupOS === 'windows'
    ? "& ([scriptblock]::Create((irm -ErrorAction Stop '" + origin + "/agent/autostart.ps1'))) -Action '" + action + "'"
    : startupOS === 'root'
      ? 'curl -fsSLo rcm-autostart-root.sh ' + origin + '/agent/autostart-root.sh && bash rcm-autostart-root.sh ' + action
      : 'curl -fsSLo rcm-autostart.sh ' + origin + '/agent/autostart.sh && bash rcm-autostart.sh ' + (startupOS === 'sudo' && action === 'install' ? 'install-sudo' : action);
  function renderAutostart() {
    for (const action of ['install','status','remove'])
      document.getElementById('startup' + action[0].toUpperCase() + action.slice(1)).textContent = startupCommand(action);
    document.getElementById('rootWarning').hidden = startupOS !== 'root';
    document.getElementById('sudoWarning').hidden = startupOS !== 'sudo';
    document.getElementById('startupWarning').hidden = startupOS === 'root';
    for (const [id,os] of [['macAutostart','macos'],['linuxAutostart','linux'],['linuxSudoAutostart','sudo'],['rootAutostart','root'],['windowsAutostart','windows']])
      document.getElementById(id).classList.toggle('selected',startupOS===os);
  }
  for (const [id,os] of [['macAutostart','macos'],['linuxAutostart','linux'],['linuxSudoAutostart','sudo'],['rootAutostart','root'],['windowsAutostart','windows']])
    document.getElementById(id).addEventListener('click', () => { startupOS=os; renderAutostart(); });
  for (const action of ['install','status','remove']) {
    const id='copyStartup'+action[0].toUpperCase()+action.slice(1);
    document.getElementById(id).addEventListener('click', () => copy(startupCommand(action), document.getElementById(id)));
  }
  renderAutostart();
  const upgrade = 'curl -fsSLo rcm-upgrade.sh ' + origin + '/agent/upgrade.sh && bash rcm-upgrade.sh ' + origin;
  document.getElementById('ptyUpgradeCommand').textContent = upgrade;
  document.getElementById('copyPtyUpgrade').addEventListener('click', () =>
    copy(upgrade, document.getElementById('copyPtyUpgrade')));
  document.getElementById('copyInvite').addEventListener('click', () => copy(raw, document.getElementById('copyInvite')));
  document.getElementById('copyCommand').addEventListener('click', () => copy(command.textContent, document.getElementById('copyCommand')));
})();