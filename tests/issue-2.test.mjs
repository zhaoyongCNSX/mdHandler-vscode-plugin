import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const root = new URL('../', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));
const defaults = Object.fromEntries(
    Object.entries(manifest.contributes.configuration.properties)
        .map(([key, property]) => [key, property.default]),
);

async function loadHandler(overrides = {}) {
    const settings = { ...defaults, ...overrides };
    const messages = [];
    const workspace = {
        getConfiguration() {
            return {
                get(key, defaultValue) {
                    return Object.hasOwn(settings, key) ? settings[key] : defaultValue;
                },
            };
        },
    };
    const window = {
        showInformationMessage(message) { messages.push(['information', message]); },
        showErrorMessage(message) { messages.push(['error', message]); },
    };
    // Both real modules use namespace imports. These are all their runtime APIs;
    // vscode.TextDocument is a type and disappears during transformation.
    const editorModule = new SyntheticModule(['workspace', 'window'], function () {
        this.setExport('workspace', workspace);
        this.setExport('window', window);
    });
    const modules = new Map();
    for (const path of ['src/config.ts', 'src/handlerMd.ts']) {
        const url = new URL(path, root);
        const source = stripTypeScriptTypes(readFileSync(url, 'utf8'), { mode: 'transform' });
        modules.set(path, new SourceTextModule(source, { identifier: url.href }));
    }
    const entry = modules.get('src/handlerMd.ts');
    await entry.link((specifier, referencingModule) => {
        if (specifier === 'vscode') return editorModule;
        if (specifier === './config' && referencingModule === entry) {
            return modules.get('src/config.ts');
        }
        throw new Error(`Unexpected import ${specifier} from ${referencingModule.identifier}`);
    });
    await entry.evaluate();
    return { Handler: entry.namespace.handler, messages };
}

function documentFrom(lines) {
    return {
        lineCount: lines.length,
        lineAt(index) {
            const text = lines[index];
            return { text, lineNumber: index, isEmptyOrWhitespace: text.trim() === '' };
        },
    };
}

function processDocument(Handler, lines) {
    const processor = new Handler(documentFrom(lines));
    assert.strictEqual(processor.startProcess(), true);
    return processor.getContent();
}

function headingAndTocLines(lines) {
    // Compare numbering, anchors and TOC exactly; unrelated blank-line handling
    // is outside this regression. The second pass still consumes the full output.
    return lines.filter(line => /^(?:#+ |<a id="toc_anchor"|\s*- \[)/.test(line));
}

test('numeric-only headings keep every digit in titles, anchors and TOC', async () => {
    const { Handler, messages } = await loadHandler({
        'MarkdownHandler.title.autoNumbering': false,
    });
    for (const title of ['360', '2025']) {
        const processor = new Handler(documentFrom([]));
        assert.deepStrictEqual(processor.checkIsTitle(`## ${title}`), {
            isTitle: true,
            titleUrlLink: `<a id="toc_anchor" name="#01-${title}"></a>`,
            titleString: `## ${title}`,
            tocString: `    - [${title}](#01-${title})`,
        });
    }
    assert.deepStrictEqual(messages, []);
});

test('numeric-leading Chinese text without a final dotted prefix is preserved', async () => {
    const { Handler } = await loadHandler({
        'MarkdownHandler.title.autoNumbering': false,
    });
    for (const [title, anchor] of [
        ['360 产品介绍', '360产品介绍'],
        ['2025 年计划', '2025年计划'],
        ['1.2 版本说明', '1.2版本说明'],
    ]) {
        const processor = new Handler(documentFrom([]));
        assert.deepStrictEqual(processor.checkIsTitle(`## ${title}`), {
            isTitle: true,
            titleUrlLink: `<a id="toc_anchor" name="#01-${anchor}"></a>`,
            titleString: `## ${title}`,
            tocString: `    - [${title}](#01-${anchor})`,
        });
    }
});

test('ordinary second- and third-level headings keep their levels', async () => {
    const { Handler } = await loadHandler({
        'MarkdownHandler.title.autoNumbering': false,
    });
    for (const [input, title, anchor, indent] of [
        ['## 普通标题', '普通标题', '01', '    '],
        ['### 三级标题', '三级标题', '001', '        '],
    ]) {
        const processor = new Handler(documentFrom([]));
        assert.deepStrictEqual(processor.checkIsTitle(input), {
            isTitle: true,
            titleUrlLink: `<a id="toc_anchor" name="#${anchor}-${title}"></a>`,
            titleString: input,
            tocString: `${indent}- [${title}](#${anchor}-${title})`,
        });
    }
});

test('plugin-generated dotted prefixes are removed and renumbered idempotently', async () => {
    const { Handler } = await loadHandler();
    for (const [input, titleString, title, anchor, indent] of [
        ['# 9. 第一章', '# 1. 第一章', '第一章', '1', ''],
        ['## 9.8. 普通标题', '## 0.1. 普通标题', '普通标题', '01', '    '],
        ['### 9.8.7. 深层标题', '### 0.0.1. 深层标题', '深层标题', '001', '        '],
    ]) {
        const expected = {
            isTitle: true,
            titleUrlLink: `<a id="toc_anchor" name="#${anchor}-${title}"></a>`,
            titleString,
            tocString: `${indent}- [${title}](#${anchor}-${title})`,
        };
        assert.deepStrictEqual(new Handler(documentFrom([])).checkIsTitle(input), expected);
        assert.deepStrictEqual(new Handler(documentFrom([])).checkIsTitle(titleString), expected);
    }
});

test('real document processing preserves numeric headings and generates the full TOC', async () => {
    const { Handler, messages } = await loadHandler({
        'MarkdownHandler.title.autoNumbering': false,
    });
    const output = processDocument(Handler, [
        '# 说明', '', '## 360', '', '## 2025', '', '## 360 产品介绍',
    ]);
    assert.deepStrictEqual(output, [
        '<!-- TOC -->',
        '',
        '- [说明](#1-说明)',
        '    - [360](#11-360)',
        '    - [2025](#12-2025)',
        '    - [360 产品介绍](#13-360产品介绍)',
        '',
        '<!-- /TOC -->',
        '', '', '',
        '<a id="toc_anchor" name="#1-说明"></a>',
        '',
        '# 说明',
        '',
        '<a id="toc_anchor" name="#11-360"></a>',
        '',
        '## 360',
        '',
        '<a id="toc_anchor" name="#12-2025"></a>',
        '',
        '## 2025',
        '',
        '<a id="toc_anchor" name="#13-360产品介绍"></a>',
        '',
        '## 360 产品介绍',
    ]);
    assert.deepStrictEqual(messages, []);
});

test('numbered document processing stays idempotent for both numbering start levels', async () => {
    for (const [startLevel, headingLines] of [
        ['#', ['# 1. 产品', '## 1.1. 360', '### 1.1.1. 2025 年计划']],
        ['##', ['# 产品', '## 1. 360', '### 1.1. 2025 年计划']],
    ]) {
        const { Handler, messages } = await loadHandler({
            'MarkdownHandler.title.numveringStartNum': startLevel,
        });
        const first = processDocument(Handler, ['# 产品', '', '## 360', '', '### 2025 年计划']);
        const expected = startLevel === '#' ? [
            '- [产品](#1-产品)',
            '    - [360](#11-360)',
            '        - [2025 年计划](#111-2025年计划)',
            '<a id="toc_anchor" name="#1-产品"></a>', headingLines[0],
            '<a id="toc_anchor" name="#11-360"></a>', headingLines[1],
            '<a id="toc_anchor" name="#111-2025年计划"></a>', headingLines[2],
        ] : [
            '- [产品](#-产品)',
            '    - [360](#1-360)',
            '        - [2025 年计划](#11-2025年计划)',
            '<a id="toc_anchor" name="#-产品"></a>', headingLines[0],
            '<a id="toc_anchor" name="#1-360"></a>', headingLines[1],
            '<a id="toc_anchor" name="#11-2025年计划"></a>', headingLines[2],
        ];
        assert.deepStrictEqual(headingAndTocLines(first), expected);
        const second = processDocument(Handler, first);
        assert.deepStrictEqual(headingAndTocLines(second), expected);
        assert.deepStrictEqual(messages, []);
    }
});
