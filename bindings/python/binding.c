#include <Python.h>

#include "../../src/tree_sitter/parser.h"

const TSLanguage *tree_sitter_c(void);

static PyObject *language(PyObject *self, PyObject *args) {
  (void)self;
  (void)args;
  return PyCapsule_New((void *)tree_sitter_c(), "tree_sitter.Language", NULL);
}

static PyMethodDef methods[] = {
  {"language", language, METH_NOARGS, "Return the C17 language capsule."},
  {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = {
  PyModuleDef_HEAD_INIT,
  .m_name = "binding",
  .m_size = -1,
  .m_methods = methods,
};

PyMODINIT_FUNC PyInit_binding(void) {
  return PyModule_Create(&module);
}
