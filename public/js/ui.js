document.addEventListener('DOMContentLoaded', function () {
    // Mobile sidebar drawer toggle
    const sidebar = document.querySelector('.sidebar');
    const toggleBtn = document.getElementById('mobileMenuBtn');
    const backdrop = document.getElementById('sidebarBackdrop');

    function closeSidebar() {
        if (sidebar) sidebar.classList.remove('open');
        if (backdrop) backdrop.classList.remove('show');
    }

    if (toggleBtn && sidebar) {
        toggleBtn.addEventListener('click', function () {
            sidebar.classList.toggle('open');
            if (backdrop) backdrop.classList.toggle('show');
        });
    }

    if (backdrop) {
        backdrop.addEventListener('click', closeSidebar);
    }

    // Dismissible alerts
    document.querySelectorAll('.alert .alert-close').forEach(btn => {
        btn.addEventListener('click', function () {
            const alertBox = btn.closest('.alert');
            if (alertBox) alertBox.remove();
        });
    });

    // Show/hide password toggle buttons
    document.querySelectorAll('[data-toggle-password]').forEach(btn => {
        btn.addEventListener('click', function () {
            const targetId = btn.getAttribute('data-toggle-password');
            const input = document.getElementById(targetId);
            if (!input) return;
            const isHidden = input.type === 'password';
            input.type = isHidden ? 'text' : 'password';
            const icon = btn.querySelector('i');
            if (icon) {
                icon.className = isHidden ? 'fa-solid fa-eye-slash' : 'fa-solid fa-eye';
            }
        });
    });

    // Business Info live Logo & Stamp preview + Default Round Stamp preview
    const bizNameInput = document.getElementById('businessNameInput');
    const logoFileInput = document.getElementById('logoFileInput');
    const logoUrlInput = document.getElementById('logoUrlInput');
    const removeLogoCheck = document.getElementById('removeLogoCheck');
    const logoPreviewBox = document.getElementById('logoPreviewBox');

    const stampFileInput = document.getElementById('stampFileInput');
    const stampUrlInput = document.getElementById('stampUrlInput');
    const removeStampCheck = document.getElementById('removeStampCheck');
    const stampPreviewBox = document.getElementById('stampPreviewBox');

    function escapeHtml(text) {
        return String(text || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function buildRoundStampSvg(storeName) {
        const clean = (storeName || 'YOUR STORE NAME').trim().toUpperCase();
        let fontSize = 14.5;
        if (clean.length > 28) fontSize = 10.5;
        else if (clean.length > 20) fontSize = 12;
        else if (clean.length > 15) fontSize = 13.5;
        const escaped = escapeHtml(clean);
        return `<svg class="default-stamp" viewBox="0 0 200 200" width="120" height="120" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <path id="previewTopArc" d="M 30,100 A 70,70 0 1,1 170,100" />
            <path id="previewBottomArc" d="M 30,105 A 70,70 0 0,0 170,105" />
          </defs>
          <g transform="rotate(-10 100 100)" fill="none" stroke="#1d4ed8">
            <circle cx="100" cy="100" r="92" stroke-width="4" />
            <circle cx="100" cy="100" r="85" stroke-width="1.5" stroke-dasharray="4 3" />
            <circle cx="100" cy="100" r="54" stroke-width="2" />
            <circle cx="100" cy="100" r="49" stroke-width="1" />
            <text fill="#1d4ed8" stroke="none" font-family="Poppins, Arial, sans-serif" font-weight="700" font-size="${fontSize}" letter-spacing="1.4">
              <textPath href="#previewTopArc" startOffset="50%" text-anchor="middle">${escaped}</textPath>
            </text>
            <text fill="#1d4ed8" stroke="none" font-family="Poppins, Arial, sans-serif" font-weight="600" font-size="11" letter-spacing="1.5">
              <textPath href="#previewBottomArc" startOffset="50%" text-anchor="middle">★ AUTHORIZED STAMP ★</textPath>
            </text>
            <text x="100" y="96" fill="#1d4ed8" stroke="none" text-anchor="middle" font-family="Poppins, Arial, sans-serif" font-weight="700" font-size="12" letter-spacing="1.5">VERIFIED</text>
            <text x="100" y="114" fill="#1d4ed8" stroke="none" text-anchor="middle" font-family="Poppins, Arial, sans-serif" font-weight="600" font-size="9.5" letter-spacing="1">ORIGINAL BILL</text>
          </g>
        </svg>`;
    }

    function updateLogoPreview() {
        if (!logoPreviewBox) return;
        const file = logoFileInput && logoFileInput.files && logoFileInput.files[0];
        if (file) {
            if (removeLogoCheck) removeLogoCheck.checked = false;
            const url = URL.createObjectURL(file);
            logoPreviewBox.innerHTML = `<img src="${url}" alt="Logo preview" class="asset-preview-img">`;
            return;
        }
        if (removeLogoCheck && removeLogoCheck.checked) {
            logoPreviewBox.innerHTML = '<span class="muted-text">No logo selected</span>';
            return;
        }
        const urlVal = (logoUrlInput ? logoUrlInput.value.trim() : '') || (logoPreviewBox.dataset.existingSrc || '');
        if (urlVal) {
            logoPreviewBox.innerHTML = `<img src="${escapeHtml(urlVal)}" alt="Logo preview" class="asset-preview-img">`;
        } else {
            logoPreviewBox.innerHTML = '<span class="muted-text">No logo selected (optional)</span>';
        }
    }

    function updateStampPreview() {
        if (!stampPreviewBox) return;
        const file = stampFileInput && stampFileInput.files && stampFileInput.files[0];
        if (file) {
            if (removeStampCheck) removeStampCheck.checked = false;
            const url = URL.createObjectURL(file);
            stampPreviewBox.innerHTML = `<img src="${url}" alt="Stamp preview" class="asset-preview-img">`;
            return;
        }
        const storeName = bizNameInput ? bizNameInput.value : '';
        if (removeStampCheck && removeStampCheck.checked) {
            stampPreviewBox.innerHTML = buildRoundStampSvg(storeName) + '<div class="muted-text" style="font-size:12px;margin-top:6px;">Default Auto Round Stamp</div>';
            return;
        }
        const urlVal = (stampUrlInput ? stampUrlInput.value.trim() : '') || (stampPreviewBox.dataset.existingSrc || '');
        if (urlVal) {
            stampPreviewBox.innerHTML = `<img src="${escapeHtml(urlVal)}" alt="Stamp preview" class="asset-preview-img">`;
        } else {
            stampPreviewBox.innerHTML = buildRoundStampSvg(storeName) + '<div class="muted-text" style="font-size:12px;margin-top:6px;">Default Auto Round Stamp</div>';
        }
    }

    if (logoFileInput) logoFileInput.addEventListener('change', updateLogoPreview);
    if (logoUrlInput) logoUrlInput.addEventListener('input', updateLogoPreview);
    if (removeLogoCheck) removeLogoCheck.addEventListener('change', updateLogoPreview);

    if (stampFileInput) stampFileInput.addEventListener('change', updateStampPreview);
    if (stampUrlInput) stampUrlInput.addEventListener('input', updateStampPreview);
    if (removeStampCheck) removeStampCheck.addEventListener('change', updateStampPreview);
    if (bizNameInput) bizNameInput.addEventListener('input', updateStampPreview);

    if (logoPreviewBox) updateLogoPreview();
    if (stampPreviewBox) updateStampPreview();
});
