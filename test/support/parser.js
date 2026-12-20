import C from "@konomanoasa/tree-sitter-c";
import Parser from "tree-sitter";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(C);
  return parser;
}

function point(source, index) {
  const lines = source.slice(0, index).split("\n");
  return { row: lines.length - 1, column: lines.at(-1).length };
}

export function editTree(tree, source, startIndex, deleteCount, insert) {
  const oldEndIndex = startIndex + deleteCount;
  const newEndIndex = startIndex + insert.length;
  const updated =
    source.slice(0, startIndex) + insert + source.slice(oldEndIndex);
  tree.edit({
    startIndex,
    oldEndIndex,
    newEndIndex,
    startPosition: point(source, startIndex),
    oldEndPosition: point(source, oldEndIndex),
    newEndPosition: point(updated, newEndIndex),
  });
  return updated;
}
