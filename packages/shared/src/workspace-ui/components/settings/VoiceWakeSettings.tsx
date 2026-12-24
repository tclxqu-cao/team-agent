import { useId, useState } from "react";
import { AudioLines, MessageCircle, Mic } from "lucide-react";
import { DEFAULT_WAKE_WORD, useUIStore } from "../../stores/uiStore";

export default function VoiceWakeSettings() {
  const headingId = useId();
  const enabled = useUIStore(state => state.wakeEnabled);
  const wakeWord = useUIStore(state => state.wakeWord);
  const setEnabled = useUIStore(state => state.setWakeEnabled);
  const setWakeWord = useUIStore(state => state.setWakeWord);
  const [draft, setDraft] = useState<string>();

  return <section className="settings-group settings-voice" aria-labelledby={headingId}>
    <h3 id={headingId}><AudioLines size={18} aria-hidden="true" />语音</h3>
    <label className="settings-row">
      <Mic size={18} aria-hidden="true" />
      <span>语音唤醒</span>
      <input type="checkbox" role="switch" className="settings-switch" checked={enabled}
        onChange={event => setEnabled(event.target.checked)} />
    </label>
    <label className="settings-row settings-voice__phrase">
      <MessageCircle size={18} aria-hidden="true" />
      <span>唤醒词</span>
      <input type="text" spellCheck={false} autoComplete="off" value={draft ?? wakeWord} placeholder={DEFAULT_WAKE_WORD}
        onChange={event => setDraft(event.target.value)}
        onBlur={() => {
          if (draft === undefined) return;
          setWakeWord(draft);
          setDraft(undefined);
        }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur();
        }} />
    </label>
  </section>;
}
