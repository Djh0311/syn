// Buffer frames during the HTTP read and skip events already represented in its cursor.
export function liveTail<T extends {epoch?: string; seq?: number}>(
  nodeId: string, subscribe: (cb: (text: string, cursor: {epoch:string; seq:number}, node: string) => void) => () => void,
  read: () => Promise<T>, initial: (value: T) => void, append: (text: string) => void, failed: (error: unknown) => void,
) {
  let disposed = false;
  let baseline: T | undefined;
  const pending: {text:string; epoch:string; seq:number}[] = [];
  function receive(text: string, cursor: {epoch:string; seq:number}, node: string) {
    if (node !== nodeId) return;
    if (!baseline) pending.push({text,...cursor});
    else if ((!baseline.epoch || baseline.epoch === cursor.epoch) && cursor.seq > (baseline.seq ?? -1)) append(text);
  }
  const off = subscribe(receive);
  void read().then(value => {
    if (disposed) return;
    baseline = value;
    initial(value);
    for (const frame of pending) receive(frame.text,frame,nodeId);
    pending.length = 0;
  }).catch(error => { if (!disposed) { off(); failed(error); } });
  return () => { disposed = true; off(); };
}
