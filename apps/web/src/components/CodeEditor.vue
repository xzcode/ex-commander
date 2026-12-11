<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/esm/vs/basic-languages/monaco.contribution';
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
const props = defineProps<{ modelValue: string; readonly?: boolean; filename: string }>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const root = ref<HTMLDivElement>(); let editor: monaco.editor.IStandaloneCodeEditor | undefined;
(self as any).MonacoEnvironment = { getWorker: () => new EditorWorker() };
const languages: Record<string, string> = { ts: 'typescript', js: 'javascript', py: 'python', md: 'markdown', sh: 'shell', yml: 'yaml', yaml: 'yaml', css: 'css', html: 'html', java: 'java', sql: 'sql' };
const language = () => languages[props.filename.split('.').pop() ?? ''] ?? 'plaintext';
onMounted(() => {
  editor = monaco.editor.create(root.value!, { value: props.modelValue, language: language(), readOnly: props.readonly, automaticLayout: true, minimap: { enabled: false }, fontSize: 13, scrollBeyondLastLine: false, tabSize: 2, wordWrap: 'off' });
  editor.onDidChangeModelContent(() => emit('update:modelValue', editor!.getValue()));
});
watch(() => props.modelValue, value => { if (editor && value !== editor.getValue()) editor.setValue(value); });
watch(() => props.readonly, readOnly => editor?.updateOptions({ readOnly }));
watch(() => props.filename, () => { const model = editor?.getModel(); if (model) monaco.editor.setModelLanguage(model, language()); });
onBeforeUnmount(() => { const model = editor?.getModel(); editor?.dispose(); model?.dispose(); });
</script>
<template><div ref="root" class="code-editor" aria-label="远程文件编辑器"></div></template>
