package tree_sitter_c_test

import (
	"testing"

	grammar "github.com/konomanoasa/tree-sitter-c/bindings/go"
	sitter "github.com/tree-sitter/go-tree-sitter"
)

func TestParsesCArrayWithMacroBound(t *testing.T) {
	source := []byte("#define N 2\nint a[N];\n")
	language := sitter.NewLanguage(grammar.Language())
	parser := sitter.NewParser()
	defer parser.Close()
	if err := parser.SetLanguage(language); err != nil {
		t.Fatal(err)
	}
	tree := parser.Parse(source, nil)
	if tree == nil {
		t.Fatal("parser returned no tree")
	}
	defer tree.Close()
	root := tree.RootNode()
	if root.Kind() != "translation_unit" || root.HasError() || root.Utf8Text(source) != string(source) {
		t.Fatalf("expected a complete translation_unit, got %s", root.ToSexp())
	}
}
