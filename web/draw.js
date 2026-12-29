// Puts the nodes of view.js into the document. Text goes in through textContent only, so that
// nothing in it is ever read as markup.

export function draw(document, parent, nodes) {
  parent.textContent = '';
  for (const node of nodes) {
    const element = document.createElement(node.tag);
    if (node.class) element.className = node.class;
    if (node.children.length > 0) draw(document, element, node.children);
    else element.textContent = node.text;
    parent.append(element);
  }
}
