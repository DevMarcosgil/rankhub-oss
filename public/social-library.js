// Social Planner, Compose tab (GHL parity W7.4, D-A5-009): puts the chosen hashtag group at the end of the post text.
// Client-side only. Nothing is sent or saved here; the author still presses Save post.
(function () {
  var pick = document.getElementById('hashtag-pick');
  var insert = document.getElementById('hashtag-insert');
  var text = document.getElementById('post-text');
  if (!pick || !insert || !text) return;
  insert.addEventListener('click', function () {
    var option = pick.options[pick.selectedIndex];
    var tags = option ? option.getAttribute('data-tags') : '';
    if (!tags) return;
    var sep = text.value && !/\s$/.test(text.value) ? ' ' : '';
    text.value = text.value + sep + tags;
    text.focus();
  });
})();
