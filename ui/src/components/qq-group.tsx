import { openUrl } from "@tauri-apps/plugin-opener";

/** Where users help each other (docs/design.md#桌面应用); problems for the developer go through feedback. */
export const QQ_GROUP = "952383261";
const INVITATION = "https://qm.qq.com/q/RWxGh0VlCu";

/** Opens the group's invitation in the browser, which hands it to QQ where it is installed. */
export function joinQqGroup() {
  void openUrl(INVITATION);
}

/** "加入", after a line telling of the group. */
export function JoinQqGroup() {
  return (
    <a
      href={INVITATION}
      className="ml-1 text-brand-text hover:underline"
      onClick={(e) => {
        e.preventDefault();
        joinQqGroup();
      }}
    >
      加入
    </a>
  );
}
