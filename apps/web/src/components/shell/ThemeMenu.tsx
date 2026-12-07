import { MonitorIcon, MoonIcon, SunIcon } from "../../ui/icons";
import { Menu, MenuGroup, MenuRadioGroup, MenuRadioItem } from "../../ui/primitives";
import { type ThemeChoice, useTheme } from "./useTheme";

const LABELS: Record<ThemeChoice, string> = { system: "System", light: "Light", dark: "Dark" };
const ICON = { system: MonitorIcon, light: SunIcon, dark: MoonIcon } as const;

/** Theme picker: System / Light / Dark, persisted in localStorage and applied to <html data-theme>. */
export function ThemeMenu({ side = "top", triggerClassName = "btn quiet" }: { side?: "top" | "bottom"; triggerClassName?: string }) {
  const { theme, setTheme } = useTheme();
  const Current = ICON[theme];
  return (
    <Menu
      trigger={
        <>
          <Current />
          <span>Theme: {LABELS[theme]}</span>
        </>
      }
      triggerClassName={triggerClassName}
      side={side}
    >
      <MenuGroup label="Theme">
        <MenuRadioGroup<ThemeChoice> value={theme} onValueChange={setTheme}>
          {(["system", "light", "dark"] as const).map((t) => {
            const Icon = ICON[t];
            return (
              <MenuRadioItem key={t} value={t} icon={<Icon />}>
                {LABELS[t]}
              </MenuRadioItem>
            );
          })}
        </MenuRadioGroup>
      </MenuGroup>
    </Menu>
  );
}
