import { useSettingsScope } from "./layout/SettingsScope";
import { useEffect, useId, useState } from "react";
import { LockKeyhole } from "lucide-react";
import type { DesktopUnlockStatus } from "../../../contracts/agent-api";
import "./mac-desktop-unlock-settings.css";

export default function MacDesktopUnlockSettings() {
  const headingId = useId();
  const helpId = useId();
  const { api } = useSettingsScope();
  const [status, setStatus] = useState<DesktopUnlockStatus | null>(null);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    api?.desktopUnlockStatus?.().then(status => {
      if (active) setStatus(status);
    }).catch(() => { if (active) setNotice("无法读取 Mac 自动解锁设置"); });
    return () => { active = false; };
  }, [api]);
  if (status?.supported === false) return null;
  const { configured = false, enabled, ready = false, unpaired = false } = status ?? {};
  const canConfigure = status !== null && enabled !== false && Boolean(api?.desktopUnlockSave);

  const update = async (operation: () => Promise<void>, changes: Partial<DesktopUnlockStatus>, message: string) => {
    setPending(true);
    setNotice("");
    try {
      await operation();
      setStatus(current => current && { ...current, ...changes });
      setNotice(message);
    } catch (error) { setNotice(error instanceof Error ? error.message : "设置保存失败"); }
    finally { setPassword(""); setPending(false); }
  };
  return <section className="settings-group mac-unlock-settings" aria-labelledby={headingId}>
    <div className="mac-unlock-heading">
      <h3 id={headingId}><LockKeyhole size={18} aria-hidden="true" />Mac 自动解锁</h3>
      {api?.desktopUnlockStatus && <>
        <span className="mac-unlock-help">
          <button type="button" className="ui-icon-button" aria-label="Mac 自动解锁说明" aria-describedby={helpId}>ⓘ</button>
          <span id={helpId} role="tooltip" className="mac-unlock-tooltip">
            保存密码后，Agent 可解锁当前桌面并继续任务。密码保存在本机钥匙串，不发送给模型。
            支持已登录账户的普通锁屏，重启后的首次登录需手动完成。密码支持英文、数字和符号，锁屏输入法请使用 ABC 或美式英文。
            {unpaired && "免配对模式下，可访问此地址的设备可以更改此设置。HTTP 连接会以明文传输密码。"}
          </span>
        </span>
        <input type="checkbox" role="switch" className="settings-switch" aria-labelledby={headingId}
          checked={enabled ?? configured} disabled={enabled === undefined || !api.desktopUnlockSetEnabled || !ready || pending}
          onChange={event => {
            const nextEnabled = event.target.checked;
            void update(() => api.desktopUnlockSetEnabled!(nextEnabled), { enabled: nextEnabled }, "");
          }} />
      </>}
    </div>
    {!api?.desktopUnlockStatus ? <div className="settings-card"><p>请在这台 Mac 的 AgentRoam 桌面端设置登录密码。</p></div>
      : (canConfigure || configured || notice || (status && !ready)) && <div className="settings-card">
        {status && !ready && <p role="status">当前连接尚未就绪</p>}
        {(canConfigure || configured) && <form onSubmit={event => {
          event.preventDefault();
          if (canConfigure && ready && password && !pending && api.desktopUnlockSave) {
            void update(() => api.desktopUnlockSave!(password), { configured: true }, "已保存，Agent 操作电脑时可自动解锁当前桌面");
          }
        }}>
          {canConfigure && <label className="settings-field">Mac 登录密码
            <input className="settings-input" type="password" autoComplete="new-password" spellCheck={false} value={password} disabled={pending}
              placeholder={configured ? "输入新密码以更新" : "输入本机登录密码"} onChange={event => setPassword(event.target.value)} />
          </label>}
          <div className={canConfigure ? "settings-actions mac-unlock-actions" : "settings-actions"}>
            {canConfigure && <button className="settings-button settings-button--primary" type="submit"
              disabled={pending || !password || !ready || !api.desktopUnlockSave}>
              {pending ? "处理中…" : configured ? "更新密码" : enabled === undefined ? "保存并启用" : "保存密码"}
            </button>}
            {configured && <button className="settings-button" type="button" disabled={pending || !ready || !api.desktopUnlockRemove}
              onClick={() => void update(() => api.desktopUnlockRemove!(), { configured: false, enabled: enabled === undefined ? undefined : false }, "已删除保存的密码")}>
              {enabled === false ? "删除已保存的密码" : "关闭并删除密码"}
            </button>}
          </div>
        </form>}
        {notice && <p role="status">{notice}</p>}
      </div>}
  </section>;
}
