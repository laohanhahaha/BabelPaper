/** Inline SVG icons (Lucide-style strokes) so the app has no icon font dependency. */

import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function make(paths: string[], name: string) {
  const Icon = ({ size = 16, ...props }: IconProps) => (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {paths.map((d, i) => (
        <path key={i} d={d} />
      ))}
    </svg>
  );
  Icon.displayName = name;
  return Icon;
}

export const IconFile = make(['M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'], 'IconFile');
export const IconSidebarLeft = make(['M4 4h16v16H4z', 'M9 4v16'], 'IconSidebarLeft');
export const IconSidebarRight = make(['M4 4h16v16H4z', 'M15 4v16'], 'IconSidebarRight');
export const IconZoomIn = make(['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M21 21l-4.35-4.35', 'M11 8v6', 'M8 11h6'], 'IconZoomIn');
export const IconZoomOut = make(['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M21 21l-4.35-4.35', 'M8 11h6'], 'IconZoomOut');
export const IconSettings = make(
  [
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
  ],
  'IconSettings',
);
export const IconLink = make(['M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71', 'M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71'], 'IconLink');
export const IconHighlight = make(['M9 11l-6 6v3h9l3-3', 'M22 12l-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L14 4'], 'IconHighlight');
export const IconUnderline = make(['M6 4v6a6 6 0 0 0 12 0V4', 'M4 20h16'], 'IconUnderline');
export const IconNote = make(['M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z'], 'IconNote');
export const IconCopy = make(['M9 9h11v11H9z', 'M5 15H4V4h11v1'], 'IconCopy');
export const IconRefresh = make(['M21 12a9 9 0 0 1-15.5 6.2L3 16', 'M3 12a9 9 0 0 1 15.5-6.2L21 8', 'M21 3v5h-5', 'M3 21v-5h5'], 'IconRefresh');
export const IconTrash = make(['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6'], 'IconTrash');
export const IconClose = make(['M18 6L6 18', 'M6 6l12 12'], 'IconClose');
export const IconList = make(['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'], 'IconList');
export const IconGrid = make(['M3 3h7v7H3z', 'M14 3h7v7h-7z', 'M14 14h7v7h-7z', 'M3 14h7v7H3z'], 'IconGrid');
export const IconBook = make(['M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z', 'M4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5'], 'IconBook');
export const IconSparkle = make(['M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'M19 17l.7 1.8 1.8.7-1.8.7L19 22l-.7-1.8-1.8-.7 1.8-.7z'], 'IconSparkle');
export const IconPause = make(['M7 4h3v16H7z', 'M14 4h3v16h-3z'], 'IconPause');
export const IconDownload = make(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M7 10l5 5 5-5', 'M12 15V3'], 'IconDownload');
export const IconAlert = make(['M12 9v4', 'M12 17h.01', 'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'], 'IconAlert');
export const IconKey = make(['M21 2l-2 2', 'M15.5 7.5l3 3L22 7l-3-3', 'M11.4 12.6a5.5 5.5 0 1 1-7.78 7.78 5.5 5.5 0 0 1 7.78-7.78z', 'M11.4 12.6L19 5'], 'IconKey');
export const IconColumns = make(['M3 4h18v16H3z', 'M12 4v16'], 'IconColumns');
export const IconRows = make(['M3 4h18v16H3z', 'M3 10h18', 'M3 15h18'], 'IconRows');
export const IconPlus = make(['M12 5v14', 'M5 12h14'], 'IconPlus');
export const IconSearch = make(['M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14z', 'M21 21l-4.35-4.35'], 'IconSearch');
export const IconSend = make(['M5 12h14', 'M13 5l7 7-7 7'], 'IconSend');
export const IconStop = make(['M6 6h12v12H6z'], 'IconStop');
export const IconChat = make(['M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z'], 'IconChat');
export const IconArtifact = make(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M8 13h8', 'M8 17h5'], 'IconArtifact');
export const IconCheck = make(['M20 6L9 17l-5-5'], 'IconCheck');
export const IconChevronDown = make(['M6 9l6 6 6-6'], 'IconChevronDown');
export const IconChevronRight = make(['M9 18l6-6-6-6'], 'IconChevronRight');
export const IconSun = make(['M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z', 'M12 1v2', 'M12 21v2', 'M4.22 4.22l1.42 1.42', 'M18.36 18.36l1.42 1.42', 'M1 12h2', 'M21 12h2', 'M4.22 19.78l1.42-1.42', 'M18.36 5.64l1.42-1.42'], 'IconSun');
export const IconMoon = make(['M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z'], 'IconMoon');
export const IconUpload = make(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'], 'IconUpload');
export const IconCpu = make(['M6 6h12v12H6z', 'M9 9h6v6H9z', 'M9 1v3', 'M15 1v3', 'M9 20v3', 'M15 20v3', 'M20 9h3', 'M20 14h3', 'M1 9h3', 'M1 14h3'], 'IconCpu');
export const IconFolder = make(['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z'], 'IconFolder');
export const IconFolderPlus = make(['M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z', 'M12 11v6', 'M9 14h6'], 'IconFolderPlus');
export const IconFilter = make(['M3 6h18', 'M6 12h12', 'M10 18h4'], 'IconFilter');
export const IconMore = make(['M12 5h.01', 'M12 12h.01', 'M12 19h.01'], 'IconMore');
export const IconArrowUp = make(['M12 19V5', 'M5 12l7-7 7 7'], 'IconArrowUp');
export const IconPaperclip = make(['M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48'], 'IconPaperclip');
export const IconImage = make(['M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z', 'M8.5 10a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'M21 15l-5-5L5 21'], 'IconImage');
export const IconTable = make(['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M3 10h18', 'M3 15h18', 'M9 3v18'], 'IconTable');
