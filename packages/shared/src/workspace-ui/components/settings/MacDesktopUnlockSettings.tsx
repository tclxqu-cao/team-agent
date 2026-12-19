import { useEffect, useId, useState } from "react";
import "./mac-desktop-unlock-settings.css";

export default function MacDesktopUnlockSettings() {
  const helpId = useId();
  const api = typeof window === "undefined" ? undefined : window.agentApi;
  const [configured, setConfigured] = useState(false);
  const [supported, setSupported] = useState(true);
  const [ready, setReady] = useState(false);
  const [unpaired, setUnpaired] = useState(false);
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  useEffect(() => {
    let active = true;
    api?.desktopUnlockStatus?.().then(status => {
      if (active) { setConfigured(status.configured); setSupported(status.supported); setReady(status.ready); setUnpaired(status.unpaired === true); }
    }).catch(() => { if (active) setNotice("无法读取 Mac 自动解锁设置"); });
    return () => { active = false; };
  }, [api]);
  if (!api?.desktopUnlockStatus) return <section className="settings-card" aria-label="Mac 自动解锁"><h2>Mac 自动解锁</h2><p>请在这台 Mac 的 AgentRoam 桌面端设置登录密码。</p></section>;
  if (!supported) return null;
  const save = async (remove = false) => {
    if (!ready) { setPassword(""); setNotice("当前连接尚未就绪，请检查服务连接与访问模式"); return; }
    setPending(true); setNotice("");
    try {
      if (remove) await api.desktopUnlockRemove!();
      else await api.desktopUnlockSave!(password);
      setConfigured(!remove);
      setNotice(remove ? "已关闭自动解锁并删除保存的密码" : ready ? "已保存，Agent 操作电脑时可自动解锁当前桌面" : "已保存，连接就绪后可自动解锁");
    } catch (error) { setNotice(error instanceof Error ? error.message : "设置保存失败"); }
    finally { setPassword(""); setPending(false); }
  };
  return <section className="settings-card" aria-label="Mac 自动解锁">
    <div className="settings-card__heading mac-unlock-heading">
      <h2>Mac 自动解锁</h2>
      <span className="mac-unlock-help">
        <button type="button" className="ui-icon-button" aria-label="Mac 自动解锁说明" aria-describedby={helpId}>ⓘ</button>
        <span id={helpId} role="tooltip" className="mac-unlock-tooltip">
          保存密码后，Agent 可解锁当前桌面并继续任务。密码保存在本机钥匙串，不发送给模型。
          支持已登录账户的普通锁屏，重启后的首次登录需手动完成。密码支持英文、数字和符号，锁屏输入法请使用 ABC 或美式英文。
          {unpaired && "免配对模式下，可访问此地址的设备可以更改此设置。HTTP 连接会以明文传输密码。"}
        </span>
      </span>
      <span className="mac-unlock-state">{configured ? "已启用" : "未设置"}</span>
    </div>
    {!ready && <p role="status">当前连接尚未就绪</p>}
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <label className="settings-field">Mac 登录密码
        <input className="settings-input" type="password" autoComplete="new-password" spellCheck={false} value={password} disabled={pending}
          placeholder={configured ? "输入新密码以更新" : "输入本机登录密码"} onChange={event => setPassword(event.target.value)} />
      </label>
      <div className="settings-actions mac-unlock-actions">
        <button className="settings-button settings-button--primary" type="submit" disabled={pending || !password || !ready}>{pending ? "处理中…" : configured ? "更新密码" : "保存并启用"}</button>
        {configured && <button className="settings-button" type="button" disabled={pending} onClick={() => void save(true)}>关闭并删除密码</button>}
      </div>
    </form>
    {notice && <p role="status">{notice}</p>}
  </section>;
}
