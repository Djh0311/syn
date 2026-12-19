import {expect,it,vi} from "vitest";
import {RemoteSocketHealthMonitor,isUnauthorizedRemoteSocketClose} from "./socketPolicy";
it("counts consecutive inactivity, correlates pong and resets the counter on a business frame",()=>{
  vi.useFakeTimers();
  try {
    const dead=vi.fn(),send=vi.fn();
    const monitor=new RemoteSocketHealthMonitor({isCurrent:()=>true,isOpen:()=>true,send,onDead:dead});
    monitor.probe(1);
    expect(monitor.acceptPong("wrong")).toBe(false);
    vi.advanceTimersByTime(15_000);
    expect(dead).not.toHaveBeenCalled();
    monitor.noteActivity();
    monitor.probe(1);
    expect(monitor.acceptPong(JSON.parse(send.mock.lastCall![1]).id)).toBe(true);
    for(let i=0;i<2;i++){monitor.probe(1);vi.advanceTimersByTime(15_000);}
    expect(dead).toHaveBeenCalledTimes(1);
    expect([401,403,1008].every(code=>isUnauthorizedRemoteSocketClose(code,""))).toBe(true);
    expect(isUnauthorizedRemoteSocketClose(1006,"")).toBe(false);
  } finally {vi.useRealTimers();}
});
