import { Menu as BaseMenu } from "@base-ui/react/menu";
import { Popover as BasePopover } from "@base-ui/react/popover";
import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import type { ReactNode } from "react";
import { CheckIcon, CloseIcon } from "../icons";

// Thin wrappers over Base UI parts that inject no <style> element (Menu, Tabs, Popover), so they run under the
// server CSP. Positioning styles go through the CSSOM, which style-src allows. See DESIGN.md.

export interface TabItem {
  value: string;
  label: ReactNode;
  content: ReactNode;
}

export function Tabs({
  label,
  tabs,
  value,
  defaultValue,
  onValueChange,
}: {
  label: string;
  tabs: readonly TabItem[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
}) {
  return (
    <BaseTabs.Root
      className="tabs"
      {...(value !== undefined ? { value } : {})}
      defaultValue={defaultValue ?? tabs[0]?.value}
      {...(onValueChange ? { onValueChange: (v: unknown) => onValueChange(String(v)) } : {})}
    >
      <BaseTabs.List className="tabs-list" aria-label={label}>
        {tabs.map((t) => (
          <BaseTabs.Tab key={t.value} value={t.value} className="tabs-tab">
            {t.label}
          </BaseTabs.Tab>
        ))}
      </BaseTabs.List>
      {tabs.map((t) => (
        <BaseTabs.Panel key={t.value} value={t.value} className="tabs-panel">
          {t.content}
        </BaseTabs.Panel>
      ))}
    </BaseTabs.Root>
  );
}

/** A dropdown menu. `trigger` is the button content; give `triggerLabel` when that content is only an icon. */
export function Menu({
  trigger,
  triggerLabel,
  triggerClassName = "btn secondary",
  side = "bottom",
  align = "start",
  children,
}: {
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  side?: "top" | "bottom" | "left" | "right";
  align?: "start" | "center" | "end";
  children: ReactNode;
}) {
  return (
    <BaseMenu.Root modal={false}>
      <BaseMenu.Trigger className={triggerClassName} {...(triggerLabel ? { "aria-label": triggerLabel } : {})}>
        {trigger}
      </BaseMenu.Trigger>
      <BaseMenu.Portal>
        <BaseMenu.Positioner className="menu-positioner" side={side} align={align} sideOffset={4}>
          <BaseMenu.Popup className="menu-popup">{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export function MenuItem({ children, onClick, disabled }: { children: ReactNode; onClick?: () => void; disabled?: boolean }) {
  return (
    <BaseMenu.Item className="menu-item" {...(onClick ? { onClick } : {})} {...(disabled ? { disabled } : {})}>
      {children}
    </BaseMenu.Item>
  );
}

export function MenuGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <BaseMenu.Group className="menu-group">
      <BaseMenu.GroupLabel className="menu-group-label">{label}</BaseMenu.GroupLabel>
      {children}
    </BaseMenu.Group>
  );
}

export function MenuRadioGroup<T extends string>({
  value,
  onValueChange,
  children,
}: {
  value: T;
  onValueChange: (value: T) => void;
  children: ReactNode;
}) {
  return (
    <BaseMenu.RadioGroup className="menu-radio-group" value={value} onValueChange={(v: unknown) => onValueChange(v as T)}>
      {children}
    </BaseMenu.RadioGroup>
  );
}

export function MenuRadioItem({ value, icon, children }: { value: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <BaseMenu.RadioItem className="menu-item menu-radio-item" value={value} closeOnClick>
      <span className="menu-item-icon" aria-hidden="true">{icon}</span>
      <span className="menu-item-label">{children}</span>
      <BaseMenu.RadioItemIndicator className="menu-indicator">
        <CheckIcon size={16} />
      </BaseMenu.RadioItemIndicator>
    </BaseMenu.RadioItem>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="menu-separator" />;
}

/** A non-modal popover with a title and a close button, anchored to its trigger. */
export function Popover({
  trigger,
  triggerLabel,
  triggerClassName = "btn quiet",
  title,
  children,
}: {
  trigger: ReactNode;
  triggerLabel?: string;
  triggerClassName?: string;
  title: ReactNode;
  children: ReactNode;
}) {
  return (
    <BasePopover.Root>
      <BasePopover.Trigger className={triggerClassName} {...(triggerLabel ? { "aria-label": triggerLabel } : {})}>
        {trigger}
      </BasePopover.Trigger>
      <BasePopover.Portal>
        <BasePopover.Positioner className="popover-positioner" sideOffset={6}>
          <BasePopover.Popup className="popover-popup">
            <div className="popover-head">
              <BasePopover.Title className="popover-title">{title}</BasePopover.Title>
              <BasePopover.Close className="btn quiet" aria-label="Close">
                <CloseIcon />
              </BasePopover.Close>
            </div>
            <BasePopover.Description render={<div />} className="popover-body">
              {children}
            </BasePopover.Description>
          </BasePopover.Popup>
        </BasePopover.Positioner>
      </BasePopover.Portal>
    </BasePopover.Root>
  );
}
