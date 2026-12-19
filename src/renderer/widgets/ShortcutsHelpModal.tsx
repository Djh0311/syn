import { formatShortcutKeys, SHORTCUT_GROUPS } from "../store/keyboardFlow";
import { Modal } from "../ui";

export function ShortcutsHelpModal({ mac, onClose }: { mac: boolean; onClose: () => void }) {
  return (
    <Modal open wide title="快捷键速查" onClose={onClose}>
      <div className="grid gap-5 sm:grid-cols-2">
        {SHORTCUT_GROUPS.map((group) => (
          <div key={group.group} className="space-y-1.5">
            <h4 className="text-xs font-medium text-muted-foreground">{group.group}</h4>
            <table className="w-full text-xs">
              <tbody>
                {group.items.map((item) => (
                  <tr key={item.label} className="border-b border-border/40 last:border-0">
                    <td className="py-1.5 pr-3 text-foreground/90">{item.label}</td>
                    <td className="py-1.5 text-right">
                      <kbd className="rounded hairline bg-background px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                        {formatShortcutKeys(item.keys, mac)}
                      </kbd>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      </div>
    </Modal>
  );
}
