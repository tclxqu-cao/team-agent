// A stream owns only its cursor. Never cache an authenticated view for other readers.
export function openRoomStream(res, rooms, key, user, after, authenticate) {
  let cursor = after, tail = 0, closed = false, heartbeat, unwatch;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    unwatch?.();
    res.end();
  };
  const send = (type, data) => {
    // One full history page may legitimately exceed the socket high-water mark.
    if (res.writableLength > 4*1024*1024) { close(); return; }
    res.write("event: "+type+"\ndata: "+JSON.stringify(data)+"\n\n");
  };
  function update(live) {
    if (closed) return;
    try {
      authenticate();
      if (live) {
        rooms.checkAccess(key,user);
        send("draft", live);
        return;
      }
      // A growing assistant reply keeps its original sequence.
      const start = tail ? tail-1 : cursor;
      const view = rooms.read(key,user,start);
      for (const m of view.messages) {
        cursor = Math.max(cursor,m.seq);
        if (!m.status && !m.userId && m.author !== "分享者") tail=m.seq;
      }
      send("room",view);
      if (view.messages.length === 100) {
        tail=0;
        setImmediate(update);
      }
    } catch { close(); }
  }
  unwatch=rooms.watch(key,user,update);
  res.on("close",close);
  res.on("error",close);
  res.writeHead(200,{
    "content-type":"text/event-stream; charset=utf-8",
    "cache-control":"private, no-store, no-transform",
    "x-accel-buffering":"no", "x-content-type-options":"nosniff",
  });
  heartbeat=setInterval(()=>{
    try {
      authenticate();
      rooms.checkAccess(key,user);
      send("pulse",null);
    } catch { close(); }
  },15000);
  heartbeat.unref();
  update();
}
