<script setup lang="ts">
import { ref } from 'vue';
import { state } from '../api';
import HelpCommand from '../components/HelpCommand.vue';

const emit = defineEmits<{ back: []; 'quick-pair': [] }>();
const active = ref<'native' | 'sudo' | 'ssh' | 'maintenance'>('native');
const sudoRule = ref<'limited' | 'password'>('limited');
const origin = window.location.origin;

const commands = {
  createUser: 'id agent >/dev/null 2>&1 || useradd -m -s /bin/bash agent\nid agent\ngetent passwd agent',
  linger: 'loginctl enable-linger agent\nloginctl show-user agent -p Linger',
  switchUser: 'su - agent\nwhoami\nprintf "%s\\n" "$HOME"\npython3 --version',
  install: 'curl -fsSLo rcm-autostart.sh ' + origin + '/agent/autostart.sh\nless rcm-autostart.sh\nbash rcm-autostart.sh install',
  status: 'bash rcm-autostart.sh status\nloginctl show-user agent -p Linger',
  upgrade: 'curl -fsSLo rcm-upgrade.sh ' + origin + '/agent/upgrade.sh\nless rcm-upgrade.sh\nbash rcm-upgrade.sh ' + origin,
  sudoEdit: 'passwd agent\nvisudo -f /etc/sudoers.d/90-rcm-agent',
  sudoRestricted: 'agent ALL=(root) NOPASSWD: /usr/bin/systemctl is-active nginx.service',
  sudoPassword: 'agent ALL=(ALL:ALL) ALL',
  sudoVerify: 'chmod 440 /etc/sudoers.d/90-rcm-agent\nvisudo -cf /etc/sudoers.d/90-rcm-agent',
  sudoInstall: 'curl -fsSLo rcm-autostart.sh ' + origin + '/agent/autostart.sh\nless rcm-autostart.sh\nbash rcm-autostart.sh install-sudo',
  sudoRestore: 'bash rcm-autostart.sh install',
  sudoStatus: 'sudo -l\nsudo whoami',
  diagnose: 'whoami\nid\nloginctl show-user agent -p Linger\nbash rcm-autostart.sh status',
  checkPython: "python3 -c 'import pty, fcntl, termios, selectors; print(\"PTY OK\")'",
  checkFingerprint: 'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256',
  rootAutostart: 'curl -fsSLo rcm-autostart-root.sh ' + origin + '/agent/autostart-root.sh\nless rcm-autostart-root.sh\nbash rcm-autostart-root.sh install'
};
</script>

<template>
  <div class="host-help-page">
    <div class="section-head host-help-heading">
      <div>
        <p class="eyebrow">HOST MANAGEMENT / GUIDE</p>
        <h2>主机管理使用帮助</h2>
        <p>从创建专用账号到远程连接、授权和维护，一页查阅实际可用的操作命令。</p>
      </div>
      <el-button class="help-return" plain @click="emit('back')">返回主机管理</el-button>
    </div>

    <div class="help-overview" aria-label="接入方式说明">
      <button type="button" class="help-option" :class="{ selected: active === 'native' }" @click="active = 'native'">
        <span class="option-index">01 / 推荐方案</span>
        <strong>Native Agent</strong>
        <span>不需要开放 SSH 端口，适合常驻服务器和内网设备。</span>
      </button>
      <button type="button" class="help-option" :class="{ selected: active === 'ssh' }" @click="active = 'ssh'">
        <span class="option-index">02 / 快速连接</span>
        <strong>直接 SSH</strong>
        <span>填写 IP、账号与密码，首次连接确认服务器身份。</span>
      </button>
      <button type="button" class="help-option" :class="{ selected: active === 'sudo' }" @click="active = 'sudo'">
        <span class="option-index">03 / 进阶管理</span>
        <strong>sudo 权限</strong>
        <span>按需授权，不必让整个 Agent 以 root 运行。</span>
      </button>
    </div>

    <el-tabs v-model="active" class="help-tabs" aria-label="主机管理帮助主题">
      <el-tab-pane label="创建 Agent 账号与配对" name="native">
        <div class="help-topic-heading">
          <h3>Linux 服务器 · 推荐部署流程</h3>
          <p>每台 Linux 服务器独立执行一次。新账号名统一使用 <code>agent</code>；前三步在目标服务器完成，不是在控制器上执行。macOS 和 Windows 设备无需创建 Linux 用户，直接使用快速配对页面的对应安装方式。</p>
        </div>

        <section class="help-step">
          <span class="help-step-index">01</span>
          <div>
            <div class="help-step-title"><h4>创建专用 agent 账号</h4><el-tag size="small" type="info">root 终端</el-tag></div>
            <p>先用现有管理员/root 身份登录目标 Linux 服务器。账号存在时不会重复创建，不需要给它默认 root 权限。</p>
            <HelpCommand command-id="help-agent-create-user" title="创建与检查 agent 账号" :command="commands.createUser" />
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">02</span>
          <div>
            <div class="help-step-title"><h4>允许未登录时保持运行</h4><el-tag size="small" type="info">root 终端</el-tag></div>
            <p>适用于使用 systemd 的 Linux。开启 linger 后，用户服务可以在退出 SSH 登录之后继续运行；设备关机或断网时仍无法在线。</p>
            <HelpCommand command-id="help-agent-linger" title="开启 24 小时用户服务" :command="commands.linger" note="预期出现 Linger=yes。非 systemd 系统不适用这组命令。" />
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">03</span>
          <div>
            <div class="help-step-title"><h4>切换到 agent 账号</h4><el-tag size="small" type="info">root 终端 → agent</el-tag></div>
            <p>确保命令显示 <code>agent</code> 和 <code>/home/agent</code>。配对与自启都以这个普通用户执行，<strong>不要在配对命令前加 sudo</strong>。</p>
            <HelpCommand command-id="help-agent-switch" title="切换用户并确认环境" :command="commands.switchUser" note="Python 3 用于 Linux/macOS 的交互式 PTY 终端；新设备配对脚本会检查 Node.js，必要时提示用户目录安装。" />
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">04</span>
          <div>
            <div class="help-step-title"><h4>生成并批准一次性配对</h4><el-tag size="small" type="success">管理后台</el-tag></div>
            <p>回到主机管理，点击「快速配对新设备」。在当前 <code>agent</code> 终端执行后台提供的安装命令，输入一次性配对码、<code>YES</code>，再在后台核对并批准六位设备确认码。</p>
            <p>配对链接只能用一次，且有有效期。不要在帮助页保存或分享配对码。</p>
            <el-button v-if="state.user?.role === 'admin'" type="primary" class="help-action" @click="emit('quick-pair')">去生成一次性配对码</el-button>
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">05</span>
          <div>
            <div class="help-step-title"><h4>设置自动启动与断线恢复</h4><el-tag size="small" type="info">agent 终端</el-tag></div>
            <p>完成配对后执行。脚本创建当前用户的 systemd 服务，支持开机保持运行、意外退出重启及网络断线后重连。普通安装模式默认不允许 sudo 提权。</p>
            <HelpCommand command-id="help-agent-autostart" title="安装用户级开机自启" :command="commands.install" note="按照脚本提示输入 YES。请先审阅下载的脚本，再运行。" />
            <HelpCommand command-id="help-agent-status" title="检查 Agent 自启状态" :command="commands.status" />
          </div>
        </section>

        <el-alert type="info" show-icon :closable="false" title="新配对不需要手动复制旧 Agent 的 Token。新 Agent 正常在线后，再撤销原来不再使用的 root Agent。" />
      </el-tab-pane>

      <el-tab-pane label="sudo 权限（高级）" name="sudo">
        <div class="help-topic-heading">
          <h3>让 agent 账号按需使用 sudo</h3>
          <p>Agent 仍以普通用户身份运行。操作系统的 sudoers 决定实际管理员权限，Remote Commander 不会自动修改系统账号或授予 root。</p>
        </div>
        <el-alert type="warning" show-icon :closable="false" title="启用 sudo 会扩大远程终端可执行的操作范围。请仅给可信 MCP 客户端授予 exec，并在主机管理中单独开启 allowExec。" />

        <section class="help-step">
          <span class="help-step-index">01</span>
          <div>
            <div class="help-step-title"><h4>设置 sudoers 规则</h4><el-tag size="small" type="info">root 终端</el-tag></div>
            <p>在每台需要 sudo 的 Linux 服务器上执行。优先选择指定命令授权；只有确实需要完整管理权限时才选择密码确认的完整 sudo。</p>
            <div class="help-presets" role="group" aria-label="sudo 授权策略">
              <el-radio-group v-model="sudoRule">
                <el-radio-button value="limited">仅允许指定命令（推荐）</el-radio-button>
                <el-radio-button value="password">完整 sudo，需密码（高风险）</el-radio-button>
              </el-radio-group>
            </div>
            <HelpCommand command-id="help-sudo-edit" title="用 visudo 打开独立规则文件" :command="sudoRule === 'password' ? commands.sudoEdit : 'visudo -f /etc/sudoers.d/90-rcm-agent'" :note="sudoRule === 'password' ? 'passwd agent 会提示在服务器本地设置 agent 密码；请不要把密码发送到聊天。' : '以下 nginx.service 仅为示例；请先确认 systemctl 的真实路径和实际服务名。'" />
            <HelpCommand command-id="help-sudo-policy" title="在 visudo 编辑器中填写一行" :command="sudoRule === 'password' ? commands.sudoPassword : commands.sudoRestricted" :note="sudoRule === 'password' ? '允许完整 root 管理操作，要求 agent 用户在交互式终端输入自己的 sudo 密码。' : '仅允许查询指定服务状态，不允许任意 root 命令；需要更多操作时再按需增加精确规则。'" />
            <HelpCommand command-id="help-sudo-verify" title="保存后检查规则文件" :command="commands.sudoVerify" />
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">02</span>
          <div>
            <div class="help-step-title"><h4>允许 systemd 用户服务使用 sudo</h4><el-tag size="small" type="warning">agent 终端</el-tag></div>
            <p>普通安装模式默认设置 <code>NoNewPrivileges=true</code>，会阻止 sudo/suid 提权。需要 sudo 时，在已配对的 <code>agent</code> 终端明确运行高级安装方式。</p>
            <HelpCommand command-id="help-sudo-install" title="sudo 兼容自启服务" :command="commands.sudoInstall" note="安装时必须输入 ENABLE_AGENT_SUDO。它不会修改 sudoers，只把该普通用户服务切换成 NoNewPrivileges=false 并重启。" />
            <p>只希望恢复安全默认配置时，可用以下命令重新安装普通模式：</p>
            <HelpCommand command-id="help-sudo-restore" title="恢复默认无提权模式" :command="commands.sudoRestore" note="按照脚本提示输入 YES，会恢复 NoNewPrivileges=true。" />
          </div>
        </section>

        <section class="help-step">
          <span class="help-step-index">03</span>
          <div>
            <div class="help-step-title"><h4>验证权限</h4><el-tag size="small" type="info">agent 终端</el-tag></div>
            <HelpCommand command-id="help-sudo-status" title="检查 sudo 允许的命令" :command="commands.sudoStatus" note="如果配置为完整 sudo，输入 agent 自己的系统密码。交互式密码只能在受保护的终端中输入，不能通过聊天或 MCP 命令参数传递。" />
          </div>
        </section>
      </el-tab-pane>

      <el-tab-pane label="直接 SSH（密码或密钥）" name="ssh">
        <div class="help-topic-heading">
          <h3>不安装 Agent，也可以直接连接服务器</h3>
          <p>适用于控制器能访问目标服务器 SSH 端口的情况。远端 SSH 服务必须已开启，并允许你选择的登录方式。</p>
        </div>
        <div class="help-compact-steps">
          <div><strong>01 · 打开主机管理</strong><p>点击「手动添加主机」，连接方式选「直接 SSH」。</p></div>
          <div><strong>02 · 输入连接信息</strong><p>填写 IP/域名、SSH 端口（通常为 22）、登录账号，以及 SSH 密码；也可以选择已保存的密钥凭据。主机 ID 已自动生成。</p></div>
          <div><strong>03 · 首次确认服务器身份</strong><p>保存时控制器会先检测 SSH 服务器主机指纹。第一次确认「信任并保存」，以后指纹改变会拒绝连接；一般不用自己填写那一长串 SHA256。</p></div>
          <div><strong>04 · 检查连接并设置权限</strong><p>创建后点击「检查连接」。远程命令还需要主机单独开启「允许终端」并授予相应的 MCP exec 权限。</p></div>
        </div>
        <el-alert type="warning" show-icon :closable="false" title="首次自动识别的指纹只是首次信任，并不能独立证明服务器身份。如果连接环境不可信，建议向云服务商或已有可信渠道核实。" />
        <el-button class="help-action" @click="emit('back')">返回主机管理添加服务器</el-button>
      </el-tab-pane>

      <el-tab-pane label="已有 Agent 与故障排查" name="maintenance">
        <div class="help-topic-heading">
          <h3>已有配对、离线或终端问题</h3>
          <p>先检查运行账号和用户服务，避免为了处理离线问题而反复创建新账号或新配对。</p>
        </div>

        <el-collapse class="help-faq" accordion>
          <el-collapse-item name="offline" title="Agent 显示离线 / 退出 SSH 后就断开">
            <p>确认设备没关机、能访问 Remote Commander HTTPS 地址，并在原配对的 <code>agent</code> 账号下检查用户服务。不要以 root 执行普通用户自启脚本。</p>
            <HelpCommand command-id="help-agent-diagnose" title="在原配对账号下检查" :command="commands.diagnose" />
            <p class="hint">如没有安装服务，回「创建 Agent 账号与配对」查看第 5 步；系统未运行 systemd 的设备不适用 loginctl。</p>
          </el-collapse-item>
          <el-collapse-item name="upgrade" title="已经配对的 Agent 如何升级？需要重新配对吗？">
            <p>不需要重新配对。必须使用之前配对的普通用户，下载同一控制器地址的升级脚本。它会备份旧 Agent 并保留 Token。</p>
            <HelpCommand command-id="help-agent-upgrade" title="同一 agent 账号执行原地升级" :command="commands.upgrade" note="执行时输入 UPGRADE_AGENT。旧配对若使用 :18443，请从原来的 :18443 页面复制脚本地址，保持控制器 origin 一致。" />
          </el-collapse-item>
          <el-collapse-item name="pty" title="交互式 sudo 提示错误 / 终端无法输入密码">
            <p>Linux/macOS 的完整 PTY 需要 Python 3；同时检查用户是否有 sudo 权限、是否明确使用了 Linux sudo（高级）用户服务模式。</p>
            <HelpCommand command-id="help-agent-python" title="检查 PTY 标准库" :command="commands.checkPython" />
            <p>普通的 MCP 命令调用不能安全地交互输入 sudo 密码；请在浏览器「远程终端」输入，或为自动化设置精确的 <code>sudo -n</code> 规则。</p>
          </el-collapse-item>
          <el-collapse-item name="root-mode" title="需要完整 root Agent，应该怎么做？">
            <p>优先使用普通 <code>agent</code> 账号加按需 sudo。只有明确需要整个 Agent 长期以 root 运行时，才使用单独的 root 配对与系统服务。</p>
            <p>在目标机器的可信 root 终端完成一份<strong>独立 root 配对</strong>：配对时按提示输入 <code>PAIR_AS_ROOT</code> 和 <code>YES</code>，再在后台核对六位码并批准。不能将普通 agent 的凭据直接提升为 root。</p>
            <HelpCommand command-id="help-agent-root-install" title="已完成 root 独立配对后安装系统服务" :command="commands.rootAutostart" note="安装时需要输入 ENABLE_ROOT_AGENT。所有获得该主机 exec 权限的客户端都可能执行 root 命令，请慎用。" />
            <p>若不再需要，在同一个 root 登录环境使用 <code>bash rcm-autostart-root.sh remove</code> 并输入 <code>REMOVE_ROOT_AGENT</code>；随后到管理后台撤销对应配对 Token。</p>
          </el-collapse-item>
          <el-collapse-item name="hostkey" title="SSH 主机指纹变了 / 密码正确却连接失败">
            <p>指纹变化时会拒绝连接，防止误连到其他设备。应先排查服务器重装、SSH 主机密钥轮换或网络中间人风险，不要直接关闭验证。</p>
            <HelpCommand command-id="help-ssh-fingerprint" title="仅在已可信的目标服务器终端上查看 SSH 主机指纹" :command="commands.checkFingerprint" />
            <p>密码 SSH 失败也可能是远端 sshd 禁用了密码登录、用户权限不足或 SSH 端口不通；控制器不会自动修改 sshd。</p>
          </el-collapse-item>
        </el-collapse>
      </el-tab-pane>
    </el-tabs>

    <div class="help-footer">
      <span>命令仅提供复制，不会自动执行到任何服务器。所有用户、sudoers 和 systemd 修改均由设备管理员在目标机器上明确操作。</span>
      <el-button text @click="emit('back')">返回主机管理</el-button>
    </div>
  </div>
</template>

<style scoped>
.host-help-page { max-width: 1180px; margin: 0 auto; }
.host-help-heading { margin-bottom: 24px; }
.host-help-heading h2 { font-size: 26px; margin-bottom: 6px; letter-spacing: -.6px; }
.host-help-heading :deep(.el-button) { border-radius: 6px; }
.help-overview { display: grid; grid-template-columns: repeat(3, minmax(0,1fr)); gap: 13px; margin-bottom: 22px; }
.help-option {
  display: flex; flex-direction: column; align-items: flex-start; gap: 8px;
  border: 1px solid #dfe5f0; border-radius: 8px; background: #fff; color: #26334b;
  cursor: pointer; text-align: left; padding: 19px 18px; min-height: 143px;
  transition: border-color .15s ease, box-shadow .15s ease;
}
.help-option:hover,.help-option.selected { border-color: #7289e2; box-shadow: 0 2px 12px #263e800b; }
.help-option.selected { box-shadow: inset 3px 0 #4263eb; }
.option-index { font-size: 10px; font-weight: 700; letter-spacing: 1.1px; color: #6374a4; }
.help-option strong { font-size: 17px; letter-spacing: -.25px; }
.help-option > span:last-child { color: #718099; line-height: 1.65; font-size: 12px; }
.help-tabs { background: #fff; border: 1px solid #e1e6ef; border-radius: 10px; padding: 16px 27px 22px; }
.help-tabs :deep(.el-tabs__header) { margin-bottom: 24px; }
.help-tabs :deep(.el-tabs__item) { font-size: 13px; font-weight: 600; }
.help-topic-heading { max-width: 740px; margin-bottom: 26px; }
.help-topic-heading h3 { margin-bottom: 8px; font-size: 20px; letter-spacing: -.3px; }
.help-topic-heading p,.help-step p { color: #64728a; font-size: 13px; line-height: 1.8; margin: 8px 0 11px; }
.help-topic-heading p { margin-bottom: 0; }
.help-step { display: grid; grid-template-columns: 38px minmax(0,1fr); gap: 14px; padding: 21px 0; border-top: 1px solid #edf0f5; }
.help-step:first-of-type { border-top: 0; }
.help-step-index { display: flex; align-items: center; justify-content: center; width: 33px; height: 33px; border: 1px solid #d6dfef; border-radius: 6px; font-size: 12px; font-weight: 800; color: #536b9b; background: #f6f8fc; }
.help-step-title { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
.help-step-title h4 { font-size: 15px; margin: 0; color: #28344b; }
.help-presets { margin: 14px 0 18px; }
.help-action { border-radius: 6px; margin: 10px 0; }
.help-compact-steps { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 13px; margin-bottom: 22px; }
.help-compact-steps > div { padding: 18px 20px; border: 1px solid #e3e8f1; border-radius: 7px; background: #fafbfd; }
.help-compact-steps strong { font-size: 14px; color: #2c3951; }
.help-compact-steps p { margin: 9px 0 0; color: #6b7890; font-size: 12px; line-height: 1.75; }
.help-faq :deep(.el-collapse-item__header) { font-size: 14px; font-weight: 600; }
.help-faq :deep(.el-collapse-item__content) { padding: 8px 8px 18px; color: #65718a; }
.help-faq p { font-size: 13px; line-height: 1.75; }
.help-footer { display: flex; justify-content: space-between; align-items: center; gap: 18px; padding: 18px 4px; color: #8793a7; font-size: 12px; line-height: 1.7; }
.help-footer :deep(.el-button) { flex-shrink: 0; }
@media(max-width:900px) {
  .help-overview { grid-template-columns: 1fr; gap: 10px; }
  .help-option { min-height: 0; padding: 13px 16px; }
  .help-tabs { padding: 11px 16px 18px; }
  .help-compact-steps { grid-template-columns: 1fr; }
}
@media(max-width:560px) {
  .host-help-heading { flex-wrap: wrap; }
  .host-help-heading h2 { font-size: 23px; }
  .help-step { grid-template-columns: 1fr; gap: 8px; }
  .help-footer { align-items: flex-start; flex-direction: column; }
  .help-tabs :deep(.el-tabs__nav-wrap) { overflow-x: auto; }
}
</style>
