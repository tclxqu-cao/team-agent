import { expect, it } from "vitest";
import { nativeReport,queueReport } from "./share-progress";

it("uses the correlated receipt and only publishes aggregate progress, never private question or tool text",()=>{
  expect(queueReport(5,{status:"queued"})).toBeUndefined();
  const active = {item:{status:"active" as const},runStatus:"active"};
  const questions = [
    {event:{type:"todo_update" as const,todos:[{title:"secret",id:"a",status:"completed" as const}]}},
    {event:{type:"ask_user" as const,questionId:"private",question:"private"}},
  ];
  const project = (text:string) => text === "public" ? "shared-id" : undefined;
  expect(nativeReport(5,{...active,events:questions},project)).toEqual({seq:5,status:"input",done:1,total:1});
  expect(nativeReport(5,{...active,events:[...questions,{event:{type:"approval_resolved",questionId:"private"}}]},project))
    .toEqual({seq:5,status:"running",done:1,total:1});
  expect(nativeReport(5,{...active,events:[{event:{type:"done",finalText:"public"}}]},project))
    .toEqual({seq:5,status:"completed",resultId:"shared-id"});
  expect(nativeReport(5,{...active,events:[{event:{type:"error",message:"private"}}]},project))
    .toEqual({seq:5,status:"failed"});
});
