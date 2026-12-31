import { useCallback, useEffect, useState, type ComponentType, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../lib/api";
import { useBlockingOverlay } from "../../lib/blocking-overlay";
import type { WorkPanelTab } from "../../stores/app-store";
import { IconArrowUpRight, IconPlus, type IconProps } from "../icons";
import { AnchoredMenu } from "../settings/AnchoredMenu";
import { Input, TooltipButton } from "../ui";

export type WorkPanelTool = {
  id: string;
  tab: WorkPanelTab;
  label: string;
  icon: ComponentType<IconProps> | null;
  initial?: string;
  description?: string;
  openWindowPluginId?: string;
};

export function WorkPanelToolRow({ item, onSelect, onDismiss }: {
  item: WorkPanelTool;
  onSelect: () => void;
  onDismiss?: () => void;
}) {
  const { t } = useTranslation();
  const pluginId = item.openWindowPluginId;
  return (
    <div className="work-panel-launcher-item">
      <button
        type="button"
        className="work-panel-launcher-row"
        data-work-panel-launcher-item={item.id}
        data-has-window-action={pluginId ? "" : undefined}
        onClick={onSelect}
      >
        <span className="work-panel-launcher-icon" aria-hidden>
          {item.icon ? <item.icon size={15} /> : <span className="work-panel-view-initial">{item.initial}</span>}
        </span>
        <span className="work-panel-launcher-label">{item.label}</span>
      </button>
      {pluginId && (
        <button
          type="button"
          className="work-panel-launcher-window"
          title={t("panel.pluginView.openWindow")}
          aria-label={`${item.label} — ${t("panel.pluginView.openWindow")}`}
          data-work-panel-launcher-window={pluginId}
          onClick={() => {
            onDismiss?.();
            void api.openPluginPanel(pluginId);
          }}
        >
          <IconArrowUpRight size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}

type ToolMenuProps = {
  tools: WorkPanelTool[];
  onSelect: (item: WorkPanelTool) => void;
};

function ToolSearch({ tools, onSelect, close }: ToolMenuProps & { close: () => void }) {
  // A native plugin view would otherwise cover the portaled menu.
  useBlockingOverlay();
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const needle = query.trim().toLocaleLowerCase();
  const matches = tools.filter(item =>
    [item.label, item.description, item.id].some(text => text?.toLocaleLowerCase().includes(needle)),
  );
  const groups = [
    { title: t("panel.new.reviewTools"), items: matches.filter(item => item.tab.kind !== "plugin") },
    { title: t("panel.new.extensions"), items: matches.filter(item => item.tab.kind === "plugin") },
  ];

  const navigate = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    const fromInput = event.target instanceof HTMLInputElement;
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-work-panel-launcher-item]"));
    if (event.key === "Enter" && fromInput) {
      event.preventDefault();
      rows[0]?.click();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    if (!rows.length) return;
    const index = rows.findIndex(row => row.parentElement?.contains(event.target as Node));
    const next = event.key === "ArrowDown" ? index + 1 : index < 0 ? rows.length - 1 : index - 1;
    if (next < 0 || next >= rows.length) event.currentTarget.querySelector("input")?.focus();
    else rows[next]?.focus();
  };

  return (
    <div className="work-panel-tool-search" onKeyDown={navigate}>
      <Input
        type="search"
        placeholder={t("panel.new.search")}
        aria-label={t("panel.new.search")}
        value={query}
        onChange={event => setQuery(event.target.value)}
      />
      <div className="work-panel-launcher-list">
        {groups.map(({ title, items }) => items.length > 0 && (
          <div key={title} role="group" aria-label={title}>
            <div className="work-panel-launcher-title">{title}</div>
            {items.map(item => (
              <WorkPanelToolRow key={item.id} item={item} onDismiss={close}
                onSelect={() => { close(); onSelect(item); }} />
            ))}
          </div>
        ))}
        {!matches.length && <div className="work-panel-launcher-title" role="status">{t("panel.new.noResults")}</div>}
      </div>
    </div>
  );
}

export function WorkPanelToolMenu({ enabled, tools, onSelect }: ToolMenuProps & { enabled: boolean }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  useEffect(() => { if (!enabled) close(); }, [enabled, close]);
  return (
    <AnchoredMenu
      open={enabled && open}
      onClose={close}
      role="dialog"
      align="end"
      initialFocus="input"
      label={t("panel.toolsAndPanels")}
      className="work-panel-tool-trigger"
      menuClassName="work-panel-tool-popover no-drag"
      trigger={ref => (
        <TooltipButton
          ref={ref}
          type="button"
          className="work-panel-new-tab"
          data-testid="work-panel-tools"
          tooltip={t("panel.toolsAndPanels")}
          ariaLabel={t("panel.toolsAndPanels")}
          aria-haspopup="dialog"
          aria-expanded={enabled && open}
          disabled={!enabled}
          onClick={() => setOpen(value => !value)}
        >
          <IconPlus size={16} />
        </TooltipButton>
      )}
    >
      <ToolSearch tools={tools} onSelect={onSelect} close={close} />
    </AnchoredMenu>
  );
}
