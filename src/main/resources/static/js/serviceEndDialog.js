// 서비스 종료 안내 창: 브라우저마다 한 번만 띄우고, 닫으면 다시 띄우지 않는다.
(function () {
    const SEEN_KEY = 'serviceEndDialogSeen';
    const dialog = document.getElementById('serviceEndDialog');
    if (!dialog || typeof dialog.showModal !== 'function') return;

    // 저장소를 쓸 수 없으면 페이지를 옮길 때마다 뜨므로 아예 띄우지 않는다(상단 배너로 안내된다).
    try {
        if (localStorage.getItem(SEEN_KEY)) return;
        localStorage.setItem(SEEN_KEY + 'Test', '1');
        localStorage.removeItem(SEEN_KEY + 'Test');
    } catch {
        return;
    }

    // 닫기 버튼, Esc, 바깥 영역 클릭 모두 close 이벤트로 모인다.
    dialog.addEventListener('close', () => {
        try { localStorage.setItem(SEEN_KEY, '1'); } catch { /* 다음 방문에 다시 보일 뿐이다 */ }
    });
    dialog.addEventListener('click', (e) => {
        if (e.target !== dialog) return;
        const r = dialog.getBoundingClientRect();
        const inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) dialog.close();
    });
    dialog.showModal();
})();
