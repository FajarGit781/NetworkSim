// Simple, generic device pictograms (no vendor artwork).
export function DeviceIcon({ kind, size = 44 }) {
  const s = { width: size, height: size };
  const stroke = 'currentColor';
  switch (kind) {
    case 'pc':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="7" y="9" width="34" height="23" rx="2" /><path d="M18 39h12M24 32v7" />
        </svg>
      );
    case 'plc':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="6" y="10" width="36" height="28" rx="2" /><path d="M14 10v28M22 10v28M30 10v28" />
          <circle cx="10" cy="16" r="1.5" fill={stroke} /><circle cx="10" cy="22" r="1.5" fill={stroke} />
        </svg>
      );
    case 'danp':
    case 'danh':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="9" y="8" width="30" height="24" rx="2" /><path d="M16 32v8M32 32v8" />
          <text x="24" y="25" fontSize="10" textAnchor="middle" fill={stroke} stroke="none" fontWeight="700">{kind === 'danp' ? 'PRP' : 'HSR'}</text>
        </svg>
      );
    case 'redbox':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="5" y="13" width="38" height="22" rx="3" />
          <path d="M12 35v6M20 35v6M28 35v6M36 35v6" />
          <path d="M11 20h6M11 25h6M11 30h6" /><rect x="24" y="18" width="14" height="12" rx="1" />
        </svg>
      );
    default: // switch
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="5" y="14" width="38" height="20" rx="3" />
          <path d="M13 21h12l-3-3M35 27H23l3 3" />
        </svg>
      );
  }
}
