import type { ReactNode, SVGProps } from "react";

// 24px stroke icons drawn for this app: currentColor, 2px stroke, round joins, always aria-hidden.
// The label lives on the control that holds the icon, never on the icon.

export type IconProps = Omit<SVGProps<SVGSVGElement>, "children"> & { size?: number };

function make(name: string, body: ReactNode) {
  function Icon({ size = 20, className, ...rest }: IconProps) {
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={className ? `icon ${className}` : "icon"}
        data-icon={name}
        {...rest}
      >
        {body}
      </svg>
    );
  }
  Icon.displayName = `${name}Icon`;
  return Icon;
}

export const PlayIcon = make("Play", <path d="M7 4.5v15L19 12 7 4.5z" />);
export const ShareIcon = make("Share", <><path d="M12 3v12" /><path d="m7 8 5-5 5 5" /><path d="M5 13v7h14v-7" /></>);
export const CheckIcon = make("Check", <path d="m5 12.5 4.5 4.5L19 7" />);
export const PlusIcon = make("Plus", <path d="M12 5v14M5 12h14" />);
export const CloseIcon = make("Close", <path d="m6 6 12 12M18 6 6 18" />);
export const MenuIcon = make("Menu", <path d="M4 6h16M4 12h16M4 18h16" />);
export const ChevronDownIcon = make("ChevronDown", <path d="m6 9 6 6 6-6" />);
export const ChevronLeftIcon = make("ChevronLeft", <path d="m15 6-6 6 6 6" />);
export const ChevronRightIcon = make("ChevronRight", <path d="m9 6 6 6-6 6" />);
export const CopyIcon = make("Copy", <><rect x="9" y="9" width="11" height="11" rx="1" /><path d="M15 9V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h4" /></>);
export const DownloadIcon = make("Download", <><path d="M12 4v11" /><path d="m7 10 5 5 5-5" /><path d="M5 20h14" /></>);
export const LinkIcon = make("Link", <><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1" /></>);
export const EyeIcon = make("Eye", <><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" /><circle cx="12" cy="12" r="3" /></>);
export const EyeOffIcon = make("EyeOff", <><path d="M3 3l18 18" /><path d="M10.6 5.1A10.6 10.6 0 0 1 12 5c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.1 4.1M6.6 6.6C3.8 8.4 2 12 2 12s3.5 7 10 7a9.8 9.8 0 0 0 5.4-1.6" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></>);
export const SunIcon = make("Sun", <><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" /></>);
export const MoonIcon = make("Moon", <path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z" />);
export const MonitorIcon = make("Monitor", <><rect x="3" y="4" width="18" height="12" rx="1" /><path d="M8 20h8M12 16v4" /></>);
export const InfoIcon = make("Info", <><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></>);
export const WarningIcon = make("Warning", <><path d="M12 3 2 20h20L12 3z" /><path d="M12 10v4M12 17h.01" /></>);
export const ErrorIcon = make("Error", <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>);
export const ExternalIcon = make("External", <><path d="M14 4h6v6" /><path d="M20 4 11 13" /><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" /></>);
export const RefreshIcon = make("Refresh", <><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" /><path d="M4 4v4h4" /><path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" /><path d="M20 20v-4h-4" /></>);

export const ICONS = Object.freeze({
  Play: PlayIcon, Share: ShareIcon, Check: CheckIcon, Plus: PlusIcon, Close: CloseIcon, Menu: MenuIcon,
  ChevronDown: ChevronDownIcon, ChevronLeft: ChevronLeftIcon, ChevronRight: ChevronRightIcon, Copy: CopyIcon,
  Download: DownloadIcon, Link: LinkIcon, Eye: EyeIcon, EyeOff: EyeOffIcon, Sun: SunIcon, Moon: MoonIcon,
  Monitor: MonitorIcon, Info: InfoIcon, Warning: WarningIcon, Error: ErrorIcon, External: ExternalIcon, Refresh: RefreshIcon,
});
