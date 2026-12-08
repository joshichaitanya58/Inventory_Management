function escapeXml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function generateDefaultStampSvg(businessName, uid = 'default') {
  const cleanName = String(businessName || 'AUTO BILL STORE').trim().toUpperCase();
  const safeId = String(uid).replace(/[^a-zA-Z0-9_-]/g, '');
  const topPathId = `stampTopArc-${safeId}`;
  const bottomPathId = `stampBottomArc-${safeId}`;

  // Scale font size slightly for longer store names so it always fits cleanly on the arc
  let fontSize = 14.5;
  if (cleanName.length > 28) fontSize = 10.5;
  else if (cleanName.length > 20) fontSize = 12;
  else if (cleanName.length > 15) fontSize = 13.5;

  const escapedStore = escapeXml(cleanName);

  return `<svg class="default-stamp" viewBox="0 0 200 200" width="130" height="130" role="img" aria-label="Official stamp for ${escapedStore}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <path id="${topPathId}" d="M 30,100 A 70,70 0 1,1 170,100" />
    <path id="${bottomPathId}" d="M 30,105 A 70,70 0 0,0 170,105" />
  </defs>
  <g transform="rotate(-10 100 100)" fill="none" stroke="#1d4ed8">
    <circle cx="100" cy="100" r="92" stroke-width="4" />
    <circle cx="100" cy="100" r="85" stroke-width="1.5" stroke-dasharray="4 3" />
    <circle cx="100" cy="100" r="54" stroke-width="2" />
    <circle cx="100" cy="100" r="49" stroke-width="1" />
    <text fill="#1d4ed8" stroke="none" font-family="Poppins, Arial, sans-serif" font-weight="700" font-size="${fontSize}" letter-spacing="1.4">
      <textPath href="#${topPathId}" startOffset="50%" text-anchor="middle">${escapedStore}</textPath>
    </text>
    <text fill="#1d4ed8" stroke="none" font-family="Poppins, Arial, sans-serif" font-weight="600" font-size="11" letter-spacing="1.5">
      <textPath href="#${bottomPathId}" startOffset="50%" text-anchor="middle">★ AUTHORIZED STAMP ★</textPath>
    </text>
    <text x="100" y="96" fill="#1d4ed8" stroke="none" text-anchor="middle" font-family="Poppins, Arial, sans-serif" font-weight="700" font-size="12" letter-spacing="1.5">VERIFIED</text>
    <text x="100" y="114" fill="#1d4ed8" stroke="none" text-anchor="middle" font-family="Poppins, Arial, sans-serif" font-weight="600" font-size="9.5" letter-spacing="1">ORIGINAL BILL</text>
  </g>
</svg>`;
}

module.exports = { generateDefaultStampSvg };
