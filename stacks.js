// The piles of widget pictures: a click puts the front one at the back.
for (const stack of document.querySelectorAll('button.stack')) {
  const pics = [...stack.querySelectorAll('img')];
  const dots = pics.map(() => document.createElement('i'));
  const row = document.createElement('span');
  row.className = 'dots';
  row.append(...dots);
  stack.append(row);
  let front = 0;
  const show = () => pics.forEach((p, i) => {
    p.dataset.at = (i - front + pics.length) % pics.length;
    p.setAttribute('aria-hidden', i !== front);
    dots[i].className = i === front ? 'on' : '';
  });
  stack.addEventListener('click', () => { front = (front + 1) % pics.length; show(); });
  show();
}
