import unittest
from importlib.resources import files
from types import CapsuleType

import tree_sitter_c as grammar

from tree_sitter import Language, Parser, Query, QueryCursor


class BindingsTest(unittest.TestCase):
    def test_macro_definition_and_packaged_highlight_query(self):
        capsule = grammar.language()
        self.assertIsInstance(capsule, CapsuleType)
        language = Language(capsule)
        self.assertEqual(language.name, "c")
        source = b"#define N 2\nint a[N];\n"
        tree = Parser(language).parse(source)
        self.assertEqual(tree.root_node.type, "translation_unit")
        self.assertFalse(tree.root_node.has_error)
        self.assertEqual(tree.root_node.text, source)
        query = Query(language, grammar.HIGHLIGHTS_QUERY)
        captures = QueryCursor(query).captures(tree.root_node)
        self.assertEqual([n.text for n in captures["constant.macro"]], [b"N"])

    def test_package_contains_python_type_files(self):
        package = files(grammar)
        for filename in ("binding.pyi", "py.typed"):
            with self.subTest(filename=filename):
                self.assertTrue(package.joinpath(filename).is_file())


if __name__ == "__main__":
    unittest.main()
