import { expect, it, vi } from "vitest";
import { LiveReply } from "./share-live";

it("coalesces text, ignores private events and does not replay late chunks",async()=>{
  vi.useFakeTimers();
  try {
    const send=vi.fn(async (_s:string)=>{});
    const settled=vi.fn();
    const reply=new LiveReply(send,settled);
    reply.consume({type:"thinking",message:"private"});
    reply.consume({type:"text_chunk",messagePhase:"commentary",text:"internal"});
    reply.consume({type:"text_chunk",text:"你",nativeTextOffset:0});
    reply.consume({type:"text_chunk",text:"好",nativeTextOffset:1});
    await vi.advanceTimersByTimeAsync(105);
    expect(send.mock.calls).toEqual([["你好"]]);
    reply.consume({type:"text_chunk",text:"好",nativeTextOffset:1});
    reply.consume({type:"text_chunk",text:"！",nativeTextOffset:2});
    await vi.advanceTimersByTimeAsync(105);
    expect(send.mock.calls[1]).toEqual(["你好！"]);
    reply.finish();
    reply.consume({type:"text_chunk",text:"stale"});
    await vi.advanceTimersByTimeAsync(2000);
    expect(send.mock.calls).toEqual([["你好"],["你好！"],[""]]);
    expect(settled).toHaveBeenCalledTimes(1);
  }finally{vi.useRealTimers()}
});
