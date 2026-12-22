import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export async function menu() {
    let muted = false;
    const output = new Writable({ write(data, enc, done) { if (!muted) process.stdout.write(data); done(); } });
    const rl = createInterface({ input: process.stdin, output, terminal: true });
    async function ask(label, fallback = '') {
        return (await rl.question(label + (fallback ? ' [' + fallback + ']' : '') + ' > ')).trim() || fallback;
    }
    async function key(label) {
        process.stdout.write(label + '（输入不显示，无需密钥时回车） > ');
        muted = true;
        try { return (await rl.question('')).trim(); }
        finally { muted = false; console.log(); }
    }
    try {
        console.log('世界书选条测试\n1  只看关键词（离线）\n2  对比关键词、Agentic 和 LoreSense');
        const mode = await ask('选择', '1');
        if (!['1','2'].includes(mode)) throw new Error('请选择 1 或 2');
        const args = mode === '1' ? {offline:true} : {compare:true};
        const source = await ask('1 内置故事  2 我的世界书和聊天  3 自定义标注集', '1');
        const file = async label => (await ask(label)).replace(/^"|"$/g, '');
        if (source === '2') {
            args.worldbook = await file('世界书 JSON 路径');
            args.chat = await file('聊天 JSONL 路径');
            if (!args.worldbook || !args.chat) throw new Error('需要两个文件');
            args.sample = await ask('抽几轮', '1');
        } else if (source === '1' || source === '3') {
            if (source === '3' && !(args.suite = await file('标注集 JSON 路径'))) throw new Error('需要标注集');
            args.case = await ask('只测一个场景可填编号，如 metaphor_alias，回车测全部');
        } else throw new Error('请选择 1、2 或 3');
        if (args.compare) {
            console.log('两家服务都会收到对话和候选资料，可能收费。每轮 Agentic 请求一次，LoreSense 默认每 16 条请求一次。');
            args['agent-base'] = await ask('Agentic 聊天接口地址（如 https://example.com/v1）');
            args['agent-model'] = await ask('聊天模型名');
            args['agent-key'] = await key('聊天接口密钥');
            args['decision-base'] = await ask('LoreSense 评分接口地址', 'https://api.subq.ai/v1/systemone');
            args['decision-model'] = await ask('评分模型名', 'subq-snap-1.3');
            args['decision-key'] = await key('评分接口密钥');
            if ((await ask('确认发送并开始测试？输入 y 继续', 'n')).toLowerCase() !== 'y') return null;
        }
        args.out = 'report-' + Date.now() + '.json';
        return args;
    } finally { rl.close(); }
}
