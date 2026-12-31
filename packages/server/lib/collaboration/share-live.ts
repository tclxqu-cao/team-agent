import type { AgentEvent } from "@agent/core";

// Coalesce only public reply text. Never forward the raw Broker event, tool arguments,
// commentary, prompts, reasoning, or a replay of an earlier turn.
export class LiveReply {
  private timer?: ReturnType<typeof setTimeout>;
  private sending = false;
  private dirty = false;
  private part = "";
  private text = "";
  private sent = false;
  private closed = false;
  constructor(private readonly send:(text:string)=>Promise<void>, private readonly settled:()=>void) {}

  consume(event:AgentEvent) {
    if (this.closed) return;
    if (event.type==="text_chunk") {
      if (event.messagePhase==="commentary" || event.isAsyncNotice || !event.text) return;
      const part=event.nativeMessageId ?? event.itemId ?? "";
      if (this.part!==part) { this.part=part; this.text=""; }
      if (event.nativeTextOffset!==undefined && event.nativeTextOffset!==this.text.length) return;
      if (this.text.length>=30000) return;
      this.text=(this.text+event.text).slice(0,30000);
      this.schedule();
    } else if (event.type==="done" || event.type==="turn_aborted" || event.type==="error") {
      this.finish();
    } else if (event.type==="tool_call") {
      this.part=""; this.text="";
      if (this.sent) this.schedule();
    }
  }
  private schedule() {
    this.dirty=true;
    if (!this.sending && !this.timer) {
      this.timer=setTimeout(()=>void this.flush(),100);
      this.timer.unref();
    }
  }
  private async flush() {
    this.timer=undefined;
    if (this.closed || this.sending || !this.dirty) return;
    this.sending=true;
    this.dirty=false;
    this.sent=!!this.text;
    try { await this.send(this.text); }
    catch { /* The periodic history sync repairs a missed frame. */ }
    finally {
      this.sending=false;
      if (this.dirty) this.schedule();
    }
  }
  finish() {
    if (this.closed) return;
    this.closed=true;
    clearTimeout(this.timer);
    this.dirty=false;
    this.text="";
    this.settled();
    // Give committed history a chance to replace the preview before clearing it.
    if (this.sent) setTimeout(()=>void this.send("").catch(()=>{}),1500).unref();
  }
}
