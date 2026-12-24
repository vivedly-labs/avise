const toggle = document.querySelector('#demo-toggle');
const alert = document.querySelector('#demo-alert');
const status = document.querySelector('.demo-status');
const review = document.querySelector('#resolve-demo');

toggle?.addEventListener('click', () => {
  const active = toggle.getAttribute('aria-pressed') === 'true';
  toggle.setAttribute('aria-pressed', String(!active));
  alert.hidden = active;
  if (status) {
    status.textContent = active ? 'All systems clear' : '1 decision needed';
    status.style.background = active ? '#e3f2e7' : '#fff0e9';
    status.style.color = active ? '#40815c' : '#c15f3d';
  }
});

review?.addEventListener('click', () => {
  review.textContent = 'Noted';
  review.setAttribute('aria-label', 'Demo conflict noted');
  review.disabled = true;
  review.style.opacity = '.6';
});
