import { SING_BOX_CONFIG, generateRuleSets, generateRules, getOutbounds, PREDEFINED_RULE_SETS} from './config.js';
import { BaseConfigBuilder } from './BaseConfigBuilder.js';
import { DeepCopy } from './utils.js';
import { t } from './i18n/index.js';

export class SingboxConfigBuilder extends BaseConfigBuilder {
    constructor(inputString, selectedRules, customRules, baseConfig, lang, userAgent) {
        if (baseConfig === undefined) {
            baseConfig = SING_BOX_CONFIG;
            if (baseConfig.dns && baseConfig.dns.servers) {
                baseConfig.dns.servers[0].detour = t('outboundNames.Node Select');
            }
        }
        super(inputString, baseConfig, lang, userAgent);
        this.selectedRules = selectedRules;
        this.customRules = customRules;
    }

    getProxies() {
        return this.config.outbounds.filter(outbound => outbound?.server != undefined);
    }

    getProxyName(proxy) {
        return proxy.tag;
    }

    convertProxy(proxy) {
        // Normalize transport fields coming from JSON subscriptions to match sing-box schema
        const p = DeepCopy(proxy);
        if (p && p.transport) {
            if (typeof p.transport === 'string') {
                let t = p.transport.toLowerCase();
                if (t === 'xhttp' || t === 'http-upgrade' || t === 'httpupgrade' || t === 'h2upgrade') {
                    t = 'httpupgrade';
                }
                p.transport = { type: t };
            } else if (typeof p.transport === 'object') {
                const tRaw = p.transport.type;
                if (typeof tRaw === 'string') {
                    let t = tRaw.toLowerCase();
                    if (t === 'xhttp' || t === 'http-upgrade' || t === 'httpupgrade' || t === 'h2upgrade') {
                        t = 'httpupgrade';
                    }
                    p.transport.type = t;
                }
                if (p.transport.type === 'grpc') {
                    // grpc should not carry path/headers
                    delete p.transport.path;
                    delete p.transport.headers;
                } else if (p.transport.headers && typeof p.transport.headers === 'object') {
                    // Normalize Host header key to lowercase 'host'
                    if (p.transport.headers.Host && !p.transport.headers.host) {
                        p.transport.headers.host = p.transport.headers.Host;
                        delete p.transport.headers.Host;
                    }
                }
            }
        }
        return p;
    }

    addProxyToConfig(proxy) {
        // Check if there are proxies with similar tags in existing outbounds
        const similarProxies = this.config.outbounds.filter(p => p.tag && p.tag.includes(proxy.tag));

        // Check if there is a proxy with identical data (excluding the tag)
        const isIdentical = similarProxies.some(p => {
            const { tag: _, ...restOfProxy } = proxy; // Exclude the tag attribute
            const { tag: __, ...restOfP } = p;       // Exclude the tag attribute
            return JSON.stringify(restOfProxy) === JSON.stringify(restOfP);
        });

        if (isIdentical) {
            // If there is a proxy with identical data, skip adding it
            return;
        }

        // If there are proxies with similar tags but different data, modify the tag name
        if (similarProxies.length > 0) {
            proxy.tag = `${proxy.tag} ${similarProxies.length + 1}`;
        }

        this.config.outbounds.push(proxy);
    }

    addAutoSelectGroup(proxyList) {
        // If there are no proxies, do not create urltest group to avoid empty outbounds error
        if (!Array.isArray(proxyList) || proxyList.length === 0) {
            return;
        }
        this.config.outbounds.unshift({
            type: "urltest",
            tag: t('outboundNames.Auto Select'),
            outbounds: DeepCopy(proxyList),
        });
    }

    addNodeSelectGroup(proxyList) {
        const base = ['DIRECT'];
        // Only reference Auto Select and proxies when proxies exist
        if (Array.isArray(proxyList) && proxyList.length > 0) {
            this.config.outbounds.unshift({
                type: "selector",
                tag: t('outboundNames.Node Select'),
                outbounds: [t('outboundNames.Auto Select'), ...proxyList, ...base]
            });
        } else {
            this.config.outbounds.unshift({
                type: "selector",
                tag: t('outboundNames.Node Select'),
                outbounds: base
            });
        }
    }

    addOutboundGroups(outbounds, proxyList) {
        outbounds.forEach(outbound => {
            if (outbound !== t('outboundNames.Node Select')) {
                const list = [t('outboundNames.Node Select')];
                if (Array.isArray(proxyList) && proxyList.length > 0) {
                    list.push(...proxyList);
                }
                this.config.outbounds.push({
                    type: "selector",
                    tag: t(`outboundNames.${outbound}`),
                    outbounds: list
                });
            }
        });
    }

    addCustomRuleGroups(proxyList) {
        if (Array.isArray(this.customRules)) {
            this.customRules.forEach(rule => {
                const list = [t('outboundNames.Node Select')];
                if (Array.isArray(proxyList) && proxyList.length > 0) {
                    list.push(...proxyList);
                }
                this.config.outbounds.push({
                    type: "selector",
                    tag: rule.name,
                    outbounds: list
                });
            });
        }
    }

    addFallBackGroup(proxyList) {
        const list = [t('outboundNames.Node Select')];
        if (Array.isArray(proxyList) && proxyList.length > 0) {
            list.push(...proxyList);
        }
        this.config.outbounds.push({
            type: "selector",
            tag: t('outboundNames.Fall Back'),
            outbounds: list
        });
    }

    formatConfig() {
        const rules = generateRules(this.selectedRules, this.customRules);
        const { site_rule_sets, ip_rule_sets } = generateRuleSets(this.selectedRules,this.customRules);

        this.config.route.rule_set = [...site_rule_sets, ...ip_rule_sets];

        // helper to push a routing rule using reject action when outbound === 'Ad Block'
        const pushRule = (rule, extra) => {
            const isReject = rule.outbound === 'Ad Block';
            const base = { ...extra };
            if (isReject) {
                this.config.route.rules.push({ ...base, action: 'reject' });
            } else {
                this.config.route.rules.push({ ...base, outbound: t(`outboundNames.${rule.outbound}`) });
            }
        };

        rules.filter(rule => !!rule.domain_suffix || !!rule.domain_keyword).map(rule => {
            pushRule(rule, {
                domain_suffix: rule.domain_suffix,
                domain_keyword: rule.domain_keyword,
                protocol: rule.protocol
            });
        });

        rules.filter(rule => !!rule.site_rules[0]).map(rule => {
            pushRule(rule, {
                rule_set: [
                    ...(rule.site_rules.length > 0 && rule.site_rules[0] !== '' ? rule.site_rules : []),
                ],
                protocol: rule.protocol
            });
        });

        rules.filter(rule => !!rule.ip_rules[0]).map(rule => {
            pushRule(rule, {
                rule_set: [
                    ...(rule.ip_rules.filter(ip => ip.trim() !== '').map(ip => `${ip}-ip`))
                ],
                protocol: rule.protocol
            });
        });

        rules.filter(rule => !!rule.ip_cidr).map(rule => {
            pushRule(rule, {
                ip_cidr: rule.ip_cidr,
                protocol: rule.protocol
            });
        });

        this.config.route.rules.unshift(
            { clash_mode: 'direct', outbound: 'DIRECT' },
            { clash_mode: 'global', outbound: t('outboundNames.Node Select') },
            { action: 'sniff' },
            { protocol: 'dns', action: 'hijack-dns' }
        );

        this.config.route.auto_detect_interface = true;
        this.config.route.final = t('outboundNames.Fall Back');

        return this.config;
    }
}