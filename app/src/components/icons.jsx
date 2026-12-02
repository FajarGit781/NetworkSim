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
    case 'hmi':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="6" y="8" width="36" height="28" rx="3" /><rect x="11" y="13" width="18" height="18" rx="1" />
          <circle cx="36" cy="17" r="2" /><circle cx="36" cy="25" r="2" /><path d="M20 36v4M28 36v4" />
        </svg>
      );
    case 'router':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <circle cx="24" cy="24" r="16" /><path d="M14 20h14l-4-4M34 28H20l4 4" />
        </svg>
      );
    case 'ied':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="8" y="6" width="32" height="36" rx="2" /><rect x="13" y="11" width="22" height="9" rx="1" />
          <circle cx="15" cy="27" r="1.6" fill={stroke} /><circle cx="21" cy="27" r="1.6" fill={stroke} /><circle cx="27" cy="27" r="1.6" fill={stroke} />
          <path d="M13 35h22" />
        </svg>
      );
    case 'mu':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="6" y="10" width="36" height="28" rx="2" />
          <path d="M10 24c3-8 6-8 9 0s6 8 9 0 6-8 9 0" /><path d="M10 33h28" strokeDasharray="2 3" />
        </svg>
      );
    case 'clock':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <circle cx="24" cy="26" r="15" /><path d="M24 17v9l6 4" /><path d="M17 6l7 5 7-5" />
        </svg>
      );
    case 'rtu':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="6" y="14" width="36" height="22" rx="2" /><path d="M12 14V8M36 14V8M12 8h24" />
          <path d="M12 22h8M12 28h8" /><rect x="26" y="20" width="10" height="10" rx="1" />
        </svg>
      );
    case 'rio':
      return (
        <svg viewBox="0 0 48 48" style={s} fill="none" stroke={stroke} strokeWidth="2.2">
          <rect x="5" y="10" width="38" height="28" rx="2" /><path d="M13 10v28M21 10v28M29 10v28M37 10v28" />
          <path d="M8 42h6M34 42h6" />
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
