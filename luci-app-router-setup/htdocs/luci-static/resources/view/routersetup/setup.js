'use strict';
'require view';
'require uci';
'require form';
'require ui';
'require rpc';
'require dom';

var callIwinfoScan = rpc.declare({
	object: 'iwinfo',
	method: 'scan',
	params: ['device'],
	nobatch: true,
	expect: { results: [] }
});

var callSystemBoard = rpc.declare({
	object: 'system',
	method: 'board'
});

var callDetect = rpc.declare({
	object: 'luci.routersetup',
	method: 'detect'
});

var callCheck = rpc.declare({
	object: 'luci.routersetup',
	method: 'check',
	params: ['deep']
});

/* LuCI перезагружает страницу сразу после применения, поэтому проверку
 * подключения запускаем уже на новой странице по этой отметке */
var VERIFY_KEY = 'routersetup-verify';

function takeVerifyMark() {
	var t = null;
	try {
		t = +sessionStorage.getItem(VERIFY_KEY);
		sessionStorage.removeItem(VERIFY_KEY);
	}
	catch (e) {}
	return (t && Date.now() - t < 180000) ? t : null;
}

function prefixToMask(prefix) {
	var bits = 0xFFFFFFFF << (32 - prefix);
	return [bits >>> 24, (bits >>> 16) & 0xFF, (bits >>> 8) & 0xFF, bits & 0xFF].join('.');
}

function firstOf(value) {
	if (Array.isArray(value))
		return value[0] || '';
	return value || '';
}

return view.extend({
	load: function() {
		return Promise.all([
			uci.changes(),
			uci.load('wireless'),
			uci.load('routersetup'),
			uci.load('network'),
			L.resolveDefault(callSystemBoard(), {})
		]);
	},

	addWanOptions: function(s) {
		var hasRadios = uci.sections('wireless', 'wifi-device').length > 0;
		var self = this, o;

		o = s.taboption('wan', form.DummyValue, '_detect', _('Connection type'));
		o.renderWidget = function(section_id) {
			return self.renderDetect(section_id);
		};

		o = s.taboption('wan', form.ListValue, 'wan_proto', _('Protocol'));
		o.rmempty = false;
		o.default = 'dhcp';
		o.value('dhcp', _('DHCP client'));
		o.value('static', _('Static address'));
		o.value('pppoe', _('PPPoE'));
		o.value('l2tp', _('L2TP'));
		o.value('pptp', _('PPTP'));
		if (hasRadios)
			o.value('wifi', _('Wi-Fi from another router'));

		o = s.taboption('wan', form.Value, 'wan_mac', _('MAC Address'),
			_('Clone MAC if required by your provider'));
		o.depends('wan_proto', 'dhcp');
		o.depends('wan_proto', 'static');
		o.datatype = 'macaddr';
		o.default = uci.get('routersetup', 'default', 'hw_mac');

		o = s.taboption('wan', form.Value, 'wan_vlan', _('VLAN ID'),
			_('Leave empty unless your provider gave you a VLAN number'));
		o.depends('wan_proto', 'dhcp');
		o.depends('wan_proto', 'static');
		o.depends('wan_proto', 'pppoe');
		o.datatype = 'range(1,4094)';

		o = s.taboption('wan', form.Value, 'wan_ipaddr', _('IP address'));
		o.depends('wan_proto', 'static');
		o.datatype = 'ip4addr';
		o.rmempty = false;

		o = s.taboption('wan', form.Value, 'wan_netmask', _('Netmask'));
		o.depends('wan_proto', 'static');
		o.datatype = 'ip4addr';
		o.value('255.255.255.0');
		o.value('255.255.252.0');
		o.value('255.255.0.0');
		o.rmempty = false;

		o = s.taboption('wan', form.Value, 'wan_gateway', _('Gateway'));
		o.depends('wan_proto', 'static');
		o.datatype = 'ip4addr';
		o.rmempty = false;

		o = s.taboption('wan', form.Value, 'wan_pppoe_user', _('Username'));
		o.depends('wan_proto', 'pppoe');

		o = s.taboption('wan', form.Value, 'wan_pppoe_pass', _('Password'));
		o.depends('wan_proto', 'pppoe');
		o.password = true;

		/* Нужен редко - когда отвечают несколько концентраторов; поэтому
		 * показываем, только если он уже задан или детект нашёл несколько. */
		o = s.taboption('wan', form.Value, 'wan_pppoe_ac', _('PPPoE server'),
			_('Leave empty to connect to any server of the provider'));
		o.depends('wan_proto', 'pppoe');
		o.transformChoices = function() {
			var cur = this.cfgvalue('default'), c = {};
			if (cur)
				c[cur] = cur;
			return c;
		};
		o.checkDepends = function(section_id) {
			if (!self.acChoices && !this.cfgvalue(section_id))
				return false;
			return form.Value.prototype.checkDepends.apply(this, [section_id]);
		};

		this.addTunnelOptions(s, 'l2tp');
		this.addTunnelOptions(s, 'pptp');
		if (hasRadios)
			this.addWifiWanOptions(s);

		o = s.taboption('wan', form.DynamicList, 'wan_dns', _('Use custom DNS servers'),
			_('Leave empty to obtain automatically from the provider'));
		o.datatype = 'ip4addr';
		o.cast = 'string';

		o = s.taboption('wan', form.Flag, 'ipv6', _('Enable IPv6'));
	},

	addTunnelOptions: function(s, kind) {
		var o;

		o = s.taboption('wan', form.Value, 'wan_' + kind + '_server', _('Server'));
		o.depends('wan_proto', kind);
		o.rmempty = false;

		o = s.taboption('wan', form.Value, 'wan_' + kind + '_user', _('Username'));
		o.depends('wan_proto', kind);

		o = s.taboption('wan', form.Value, 'wan_' + kind + '_pass', _('Password'));
		o.depends('wan_proto', kind);
		o.password = true;
	},

	protoLabel: function(proto) {
		return {
			dhcp: _('DHCP client'), static: _('Static address'),
			pppoe: _('PPPoE'), l2tp: _('L2TP'), pptp: _('PPTP'),
			wifi: _('Wi-Fi from another router')
		}[proto] || proto;
	},

	formOption: function(name, section_id) {
		var o = this.map.lookupOption(name, section_id);
		return o ? o[0] : null;
	},

	setFormValue: function(name, section_id, value) {
		var o = this.formOption(name, section_id);
		var el = o ? o.getUIElement(section_id) : null;
		if (el)
			el.setValue(value);
	},

	focusOption: function(name, section_id) {
		var o = this.formOption(name, section_id);
		var el = o ? o.getUIElement(section_id) : null;
		var input = (el && el.node) ? el.node.querySelector('input') : null;
		if (input)
			input.focus();
	},

	/* Привязку по MAC снаружи не отличить от молчащего провайдера, поэтому
	 * в таких исходах даём MAC роутера для поддержки или личного кабинета. */
	macHelp: function(section_id, mac) {
		return [
			E('p', {}, [
				_('If the provider ties the connection to a MAC address, this router has to be registered with it: call the provider support and give them the MAC address of the router, or enter it in your account on the provider website.'),
				mac ? E('br') : '',
				mac ? E('strong', { 'style': 'user-select:all' }, _('MAC address of the router: %s').format(mac.toUpperCase())) : ''
			]),
			E('p', {}, _('Or enter the MAC address of your old router in the “MAC Address” field (it is usually printed on its label).'))
		];
	},

	renderDetect: function(section_id) {
		var self = this;

		this.detectButton = E('button', {
			'class': 'cbi-button cbi-button-action',
			'type': 'button',
			'click': function() { self.runDetect(section_id, false); }
		}, _('Detect automatically'));
		this.detectResult = E('div', { 'class': 'routersetup-detect-result' });

		return E('div', {}, [ this.detectButton, this.detectResult ]);
	},

	showDetect: function(kind, content) {
		dom.content(this.detectResult, content
			? E('div', { 'class': 'alert-message ' + kind }, content)
			: null);
	},

	/* Детект ничего не пишет в конфиг: только выставляет протокол в форме, а
	 * применяется он обычным «Сохранить и применить». */
	runDetect: function(section_id, auto) {
		var self = this, btn = this.detectButton;
		var protoOpt = this.formOption('wan_proto', section_id);
		var startProto = protoOpt.formvalue(section_id);

		btn.disabled = true;
		btn.classList.add('spinning');
		this.showDetect('notice',
			E('p', {}, _('Checking how your provider delivers the Internet, this takes up to 15 seconds…')));

		/* детект уже идёт (страницу перезагрузили) - дожидаемся его конца */
		var attempt = function(n) {
			return L.resolveDefault(callDetect(), null).then(function(r) {
				if (r && r.error === 'busy' && n > 0)
					return new Promise(function(resolve) {
						window.setTimeout(resolve, 3000);
					}).then(function() { return attempt(n - 1); });
				return r;
			});
		};

		return attempt(5).then(function(r) {
			/* пока шёл детект, пользователь сам выбрал протокол - не перебиваем */
			var untouched = protoOpt.formvalue(section_id) === startProto;
			self.applyDetect(section_id, r, untouched, auto);
		}).finally(function() {
			btn = self.detectButton;
			btn.disabled = false;
			btn.classList.remove('spinning');
		});
	},

	applyDetect: function(section_id, r, untouched, auto) {
		var self = this;
		var setProto = function(proto) {
			if (!untouched)
				return false;
			self.setFormValue('wan_proto', section_id, proto);
			self.map.checkDepends();
			return true;
		};

		if (!r || r.error === 'no_device') {
			this.showDetect('warning', auto ? null :
				E('p', {}, _('Could not detect the connection type automatically. Select the protocol your provider specified in the contract.')));
			return;
		}

		if (r.error === 'busy') {
			this.showDetect('notice', E('p', {}, _('Detection is already running, try again in a few seconds.')));
			return;
		}

		if (r.current && r.current.internet) {
			this.showDetect('success', E('p', {},
				_('The Internet is already working (%s). You do not need to change anything here.')
					.format(this.protoLabel(r.current.proto))));
			return;
		}

		if (r.link === false) {
			var lp = r.lan_port || {};
			if (lp.pppoe && lp.pppoe.ok)
				this.showDetect('warning', E('p', {},
					_('The provider cable is not in the WAN (Internet) port: the provider answers on one of the LAN ports. Move the cable to the WAN (Internet) port and press “Detect automatically” again.')));
			else if (lp.dhcp && lp.dhcp.ok)
				this.showDetect('warning', E('p', {},
					_('Nothing is connected to the WAN (Internet) port, but a device with its own DHCP server answers on one of the LAN ports. If it is the provider cable or its modem, move it to the WAN (Internet) port and press “Detect automatically” again.')));
			else
				this.showDetect('warning', E('p', {},
					_('The provider cable is not connected to the WAN (Internet) port of the router. Plug it in and press “Detect automatically” again.')));
			return;
		}

		/* номер VLAN меняем, только если провайдер ответил: ответ без тега
		 * значит, что VLAN из прошлых настроек лишний */
		var found = r.vlan || r, vlanNote = '';
		var answered = (found.pppoe && found.pppoe.ok) || (found.dhcp && found.dhcp.ok);
		if (untouched && answered)
			this.setFormValue('wan_vlan', section_id, r.vlan ? String(r.vlan.id) : '');
		if (r.vlan)
			vlanNote = E('p', {}, _('Your provider answers in VLAN %d, the VLAN number is filled in automatically.').format(r.vlan.id));

		if (found.pppoe && found.pppoe.ok) {
			var acs = found.pppoe.ac || [];
			var msg = [
				E('p', {}, _('Your provider uses PPPoE. Enter the username and password from your contract.')),
				vlanNote
			];

			/* закреплённый ранее сервер больше не отвечает - с ним не подключиться */
			var curAc = this.formOption('wan_pppoe_ac', section_id).formvalue(section_id);
			if (curAc && acs.indexOf(curAc) === -1)
				this.setFormValue('wan_pppoe_ac', section_id, '');

			if (acs.length > 1) {
				this.acChoices = acs;
				var acEl = this.formOption('wan_pppoe_ac', section_id).getUIElement(section_id);
				if (acEl && acEl.addChoices)
					acEl.addChoices(acs);
				msg.push(E('p', {}, _('Several provider servers answered: %s. Usually any of them works; if the connection does not come up, select the server named by your provider in the “PPPoE server” field.').format(acs.join(', '))));
			}
			else if (acs.length) {
				msg.push(E('p', {}, _('Provider server: %s').format(acs[0])));
			}

			setProto('pppoe') && this.focusOption('wan_pppoe_user', section_id);
			this.map.checkDepends();
			this.showDetect('success', msg);
			return;
		}

		if (found.dhcp && found.dhcp.ok) {
			setProto('dhcp');
			this.showDetect('success', [
				E('p', {}, _('Your provider assigns the settings automatically (DHCP). Nothing needs to be entered here, just save the settings.')),
				vlanNote
			]);
			return;
		}

		this.showDetect('warning', [
			E('p', {}, _('The provider did not answer over DHCP or PPPoE. Usually this means one of the following:')),
			E('ul', {}, [
				E('li', {}, _('your contract specifies a static IP address: select “Static address” and copy the address, netmask and gateway from the contract;')),
				E('li', {}, _('the provider has tied the connection to the MAC address of another device (see below);')),
				E('li', {}, _('the connection has not been activated yet: contact your provider support.'))
			])
		].concat(this.macHelp(section_id, r.mac)));
	},

	wanSnapshot: function() {
		var s = uci.get('routersetup', 'default') || {};
		return JSON.stringify(Object.keys(s).filter(function(k) {
			return /^(wan_|ipv6$|setup_done$)/.test(k);
		}).sort().map(function(k) { return [k, s[k]]; }));
	},

	/* После применения опрашиваем роутер, пока подключение не поднимется или
	 * не станет понятно, почему нет. Сеть перезагружается через 15 с после
	 * применения (см. init-скрипт); судим только после этого, отсчёт - от
	 * since_reload. */
	verifyConnection: function(started) {
		var self = this, lastSince = 0;

		ui.showModal(_('Checking the Internet connection…'), [
			E('p', { 'class': 'spinning' },
				_('The router is applying the settings and connecting to your provider. This takes up to a minute.'))
		]);

		return new Promise(function(resolve) {
			var poll = function() {
				var elapsed = (Date.now() - started) / 1000;
				var deep = lastSince >= 25;

				L.resolveDefault(callCheck(deep), null).then(function(r) {
					var verdict = self.judgeCheck(r, elapsed, deep);
					if (r && r.since_reload != null)
						lastSince = r.since_reload;
					if (verdict)
						self.showCheckResult(verdict, r, resolve);
					else
						window.setTimeout(poll, 3000);
				});
			};
			window.setTimeout(poll, 5000);
		});
	},

	judgeCheck: function(r, elapsed, final) {
		if (!r)
			return (elapsed > 90) ? 'failed' : null;

		/* свежей отметки нет - init-скрипт ничего не применял */
		if (r.since_apply == null || r.since_apply > elapsed + 15)
			return (elapsed > 15) ? 'skip' : null;

		/* сеть ещё не перезагружена под новые настройки */
		if (r.since_reload == null)
			return (r.since_apply > 60) ? 'failed' : null;
		if (r.since_reload < 5)
			return null;
		if (r.internet)
			return 'ok';
		if (r.auth_failed)
			return 'auth';
		if (!final)
			return null;
		if (r.pppoe_no_answer)
			return 'pppoe_silent';
		if (r.portal)
			return 'portal';
		if (r.address)
			return 'no_internet';
		if (r.proto === 'dhcp')
			return 'no_lease';
		return 'failed';
	},

	showCheckResult: function(verdict, r, resolve) {
		var self = this, sid = 'default', title, body = [], buttons = [];
		var close = function() {
			ui.hideModal();
			resolve();
		};

		switch (verdict) {
		case 'skip':
			return close();

		case 'ok':
			title = _('The Internet is working');
			body.push(E('p', {}, r.address
				? _('The router is connected to your provider, address %s.').format(r.address)
				: _('The router is connected to your provider.')));
			break;

		case 'auth':
			title = _('The provider rejected the username or password');
			body.push(E('p', {}, _('Check the username and password from your contract: letter case matters, and there must be no extra spaces.')));
			body.push(E('p', {}, _('If the data is correct, the provider may still be holding the session of your old router. Turn the old router off, wait 10–15 minutes and save the settings again.')));
			buttons.push(E('button', {
				'class': 'btn cbi-button-action',
				'click': function() {
					close();
					self.focusOption(r.proto === 'pppoe' ? 'wan_pppoe_user' : 'wan_' + r.proto + '_user', sid);
				}
			}, _('Fix')));
			break;

		case 'pppoe_silent':
			title = _('The provider does not answer over PPPoE');
			body.push(E('p', {}, _('Make sure the provider cable is plugged into the WAN (Internet) port. If your provider uses a different connection type, press “Detect automatically” on the Internet tab.')));
			break;

		case 'no_lease':
			title = _('The provider did not assign an address');
			body.push(E('p', {}, _('Usually this means that the provider has tied the connection to the MAC address of another device.')));
			body = body.concat(this.macHelp(sid, r.mac));
			break;

		case 'portal':
			title = _('The provider asks you to sign in through the browser');
			body.push(E('p', {}, _('The router is connected, but the provider redirects all sites to its own page (%s): sign-in with the data from your contract, or a reminder to top up the balance. Open that page and follow the instructions, the router settings do not need to be changed.').format(r.portal)));
			buttons.push(E('a', {
				'class': 'btn cbi-button-action',
				'href': 'http://' + r.portal + '/',
				'target': '_blank',
				'rel': 'noreferrer'
			}, _('Open the page')));
			break;

		case 'no_internet':
			title = _('Connected to the provider, but there is no Internet');
			if (r.hint && r.hint.server) {
				var isp = { Beeline: _('Beeline') }[r.hint.isp] || r.hint.isp;
				body.push(E('p', {},
					_('It looks like %s: the Internet goes through an %s connection to server %s. Press “Configure”, enter the username and password from your contract and save the settings.')
						.format(isp, r.hint.proto.toUpperCase(), r.hint.server)));
				buttons.push(E('button', {
					'class': 'btn cbi-button-action',
					'click': function() {
						close();
						self.setFormValue('wan_proto', sid, r.hint.proto);
						self.map.checkDepends();
						self.setFormValue('wan_' + r.hint.proto + '_server', sid, r.hint.server);
						self.focusOption('wan_' + r.hint.proto + '_user', sid);
					}
				}, _('Configure')));
			}
			else {
				body.push(E('p', {}, _('Common causes: the account is not paid or not activated yet, or the provider has tied the connection to the MAC address of another device.')));
				body = body.concat(this.macHelp(sid, r.mac));
			}
			break;

		default:
			title = _('Could not connect to the Internet');
			body.push(E('p', {}, _('Check the settings on the Internet tab and the provider cable.')));
		}

		buttons.push(E('button', { 'class': 'btn', 'click': close }, _('Close')));
		ui.showModal(title, body.concat([ E('div', { 'class': 'right' }, buttons) ]));
	},

	wispChoice: {},

	wispMeta: function(section, section_id) {
		var ssid = section.formvalue(section_id, 'wan_wifi_ssid');
		var key = section.formvalue(section_id, 'wan_wifi_key');
		if (this.wispChoice.ssid && this.wispChoice.ssid === ssid)
			return { radio: this.wispChoice.radio, enc: this.wispChoice.enc };
		if (ssid && uci.get('routersetup', section_id, 'wan_wifi_ssid') === ssid)
			return {
				radio: uci.get('routersetup', section_id, 'wan_wifi_radio'),
				enc: uci.get('routersetup', section_id, 'wan_wifi_enc')
			};
		return { radio: null, enc: key ? 'psk2' : 'none' };
	},

	encFromScan: function(bss) {
		var e = bss.encryption || {};
		var auth = e.authentication || [], wpa = e.wpa || [];
		if (!e.enabled)
			return 'none';
		if (auth.indexOf('sae') !== -1)
			return (auth.indexOf('psk') !== -1) ? 'sae-mixed' : 'sae';
		if (wpa.indexOf(1) !== -1 && wpa.indexOf(2) !== -1)
			return 'psk-mixed';
		if (wpa.indexOf(1) !== -1)
			return 'psk';
		return 'psk2';
	},

	encLabel: function(enc) {
		return {
			none: _('Open'), psk: 'WPA', psk2: 'WPA2',
			'psk-mixed': 'WPA/WPA2', sae: 'WPA3', 'sae-mixed': 'WPA2/WPA3'
		}[enc] || enc;
	},

	handleWifiScan: function(section_id) {
		var self = this;
		var radios = uci.sections('wireless', 'wifi-device')
			.map(function(sec) { return sec['.name']; });

		ui.showModal(_('Searching for Wi-Fi networks…'), [
			E('p', { 'class': 'spinning' },
				_('Scanning the air, this takes a few seconds…'))
		]);

		Promise.all(radios.map(function(r) {
			return callIwinfoScan(r).then(function(list) {
				return (list || []).map(function(bss) {
					bss._radio = r;
					return bss;
				});
			}, function() { return []; });
		})).then(function(lists) {
			var all = [].concat.apply([], lists).filter(function(bss) {
				return bss.ssid;
			});

			all.sort(function(a, b) {
				return (b.signal || -100) - (a.signal || -100);
			});

			var seen = {}, nets = [];
			all.forEach(function(bss) {
				if (seen[bss.ssid])
					return;
				seen[bss.ssid] = true;
				nets.push(bss);
			});

			if (!nets.length) {
				ui.showModal(_('Select a Wi-Fi network'), [
					E('p', {}, _('No networks found. Make sure the other router is powered on and in range.')),
					E('div', { 'class': 'right' }, [
						E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel'))
					])
				]);
				return;
			}

			var rows = nets.map(function(bss) {
				var enc = self.encFromScan(bss);
				var q = (bss.quality && bss.quality_max)
					? Math.round(100 * bss.quality / bss.quality_max) + '%'
					: (bss.signal || 0) + ' dBm';
				var band = (bss.channel <= 14) ? _('2.4 GHz') : _('5 GHz');

				return E('tr', {
					'class': 'tr cbi-rowstyle-1',
					'style': 'cursor:pointer',
					'click': function() {
						self.wispChoice = { ssid: bss.ssid, radio: bss._radio, enc: enc };
						var el = self.wispSsidOpt.getUIElement(section_id);
						if (el)
							el.setValue(bss.ssid);
						ui.hideModal();
					}
				}, [
					E('td', { 'class': 'td' }, bss.ssid),
					E('td', { 'class': 'td' }, band),
					E('td', { 'class': 'td' }, q),
					E('td', { 'class': 'td' }, self.encLabel(enc))
				]);
			});

			ui.showModal(_('Select a Wi-Fi network'), [
				E('table', { 'class': 'table' }, [
					E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, _('Network')),
						E('th', { 'class': 'th' }, _('Band')),
						E('th', { 'class': 'th' }, _('Signal')),
						E('th', { 'class': 'th' }, _('Security'))
					])
				].concat(rows)),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, _('Cancel'))
				])
			]);
		});
	},

	addWifiWanOptions: function(s) {
		var self = this, o;

		o = s.taboption('wan', form.Value, 'wan_wifi_ssid', _('Wi-Fi network to connect to'),
			_('The network of the other router that shares its internet'));
		o.depends('wan_proto', 'wifi');
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		self.wispSsidOpt = o;

		o = s.taboption('wan', form.Button, '_wifi_scan', ' ');
		o.depends('wan_proto', 'wifi');
		o.inputtitle = _('Search for networks…');
		o.inputstyle = 'action';
		o.onclick = function(ev, section_id) {
			return self.handleWifiScan(section_id);
		};

		o = s.taboption('wan', form.Value, 'wan_wifi_key', _('Password of that network'),
			_('Leave empty for an open network'));
		o.depends('wan_proto', 'wifi');
		o.password = true;
		o.datatype = 'wpakey';
		o.validate = function(section_id, value) {
			var meta = self.wispMeta(this.section, section_id);
			if (!value && meta.enc && meta.enc !== 'none')
				return _('This network is protected — enter its password');
			return true;
		};

		o = s.taboption('wan', form.Value, 'wan_wifi_radio');
		o.render = function() { return Promise.resolve(E('div')); };
		o.parse = function(section_id) {
			if (this.section.formvalue(section_id, 'wan_proto') !== 'wifi')
				return Promise.resolve(this.remove(section_id));
			var meta = self.wispMeta(this.section, section_id);
			if (meta.radio && meta.radio !== this.cfgvalue(section_id))
				return Promise.resolve(this.write(section_id, meta.radio));
			if (!meta.radio && this.cfgvalue(section_id))
				return Promise.resolve(this.remove(section_id));
			return Promise.resolve();
		};

		o = s.taboption('wan', form.Value, 'wan_wifi_enc');
		o.render = function() { return Promise.resolve(E('div')); };
		o.parse = function(section_id) {
			if (this.section.formvalue(section_id, 'wan_proto') !== 'wifi')
				return Promise.resolve(this.remove(section_id));
			var meta = self.wispMeta(this.section, section_id);
			if (meta.enc && meta.enc !== this.cfgvalue(section_id))
				return Promise.resolve(this.write(section_id, meta.enc));
			return Promise.resolve();
		};
	},

	addLanOptions: function(s) {
		var o;

		o = s.taboption('lan', form.Value, 'lan_ipaddr', _('Router IP address'));
		o.datatype = 'ip4addr';
		o.rmempty = false;
		o.forcewrite = true;
		o.cfgvalue = function(section_id) {
			var addr = firstOf(uci.get('network', 'lan', 'ipaddr'));
			if (addr)
				return addr.split('/')[0];
			return firstOf(uci.get('routersetup', section_id, 'lan_ipaddr')).split('/')[0];
		};

		o = s.taboption('lan', form.Value, 'lan_netmask', _('Netmask'));
		o.datatype = 'ip4addr';
		o.value('255.255.255.0');
		o.rmempty = false;
		o.forcewrite = true;
		o.cfgvalue = function(section_id) {
			var addr = firstOf(uci.get('network', 'lan', 'ipaddr'));
			if (addr.indexOf('/') !== -1)
				return prefixToMask(parseInt(addr.split('/')[1], 10));
			return uci.get('network', 'lan', 'netmask')
				|| uci.get('routersetup', section_id, 'lan_netmask')
				|| '255.255.255.0';
		};
	},

	addWifiOptions: function(s) {
		var o;

		o = s.taboption('wifi', form.Flag, 'unify_ssid', _('Same name for both Wi‑Fi bands'));
		o.default = o.disabled;
		o.rmempty = false;

		o = s.taboption('wifi', form.Value, 'wifi_ssid', _('Wi-Fi network name'));
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		o.depends('unify_ssid', '1');

		o = s.taboption('wifi', form.Value, 'wifi_key', _('Wi-Fi Password'));
		o.datatype = 'wpakey';
		o.password = true;
		o.rmempty = false;
		o.depends('unify_ssid', '1');

		o = s.taboption('wifi', form.Value, 'wifi_ssid2', _('Wi-Fi 2.4Ghz network name'));
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		o.depends('unify_ssid', '0');

		o = s.taboption('wifi', form.Value, 'wifi_key2', _('Wi-Fi 2.4Ghz Password'));
		o.datatype = 'wpakey';
		o.password = true;
		o.rmempty = false;
		o.depends('unify_ssid', '0');

		o = s.taboption('wifi', form.Value, 'wifi_ssid5', _('Wi-Fi 5Ghz network name'));
		o.datatype = 'maxlength(32)';
		o.rmempty = false;
		o.depends('unify_ssid', '0');

		o = s.taboption('wifi', form.Value, 'wifi_key5', _('Wi-Fi 5Ghz Password'));
		o.datatype = 'wpakey';
		o.password = true;
		o.rmempty = false;
		o.depends('unify_ssid', '0');
	},

	addExtraOptions: function(s) {
		var o;

		o = s.taboption('extra', form.Flag, 'hide_menu', _('Hide from menu'),
			_('Remove the Quick Setup entry from the LuCI menu. To bring it back, open System → Quick Setup.'));
		o.default = '0';
		o.rmempty = false;

		o = s.taboption('wan', form.Value, 'setup_done');
		o.render = function() { return Promise.resolve(E('div')); };
		o.parse = function(section_id) {
			if (this.cfgvalue(section_id) !== '1')
				return Promise.resolve(this.write(section_id, '1'));
			return Promise.resolve();
		};
	},

	handleSaveApply: function(ev, mode) {
		var self = this;
		var wanBefore = this.wanSnapshot();
		var lanBefore = uci.get('routersetup', 'default', 'lan_ipaddr');

		document.addEventListener('uci-applied', function onApplied() {
			document.removeEventListener('uci-applied', onApplied);

			if (uci.get('routersetup', 'default', 'hide_menu') == '1') {
				ui.menu.flushCache();
				window.location = L.url('admin');
				return;
			}

			/* сменился адрес роутера - браузер всё равно потеряет страницу */
			if (self.wanSnapshot() !== wanBefore &&
			    uci.get('routersetup', 'default', 'lan_ipaddr') === lanBefore) {
				try { sessionStorage.setItem(VERIFY_KEY, String(Date.now())); }
				catch (e) {}
			}
		});

		return this.super('handleSaveApply', [ev, mode]);
	},

	render: function(data) {
		var hasWifi = uci.sections('wireless', 'wifi-device').length > 0;
		var board = (data && data[4]) || {};
		var model = (board.model || '').trim();
		var m, s;

		var descr = model
			? _('Here you can perform a simple initial setup of your %s').format(model)
			: _('Here you can perform a simple initial setup of your router.');

		m = this.map = new form.Map('routersetup', [_('Initial Router Setup')], descr);

		s = m.section(form.NamedSection, 'default', 'routersetup');
		s.addremove = false;

		s.tab('wan', _('Internet'), _('Select the protocol that matches your provider settings.'));
		s.tab('lan', _('Network'), _('Specify the router IP address'));
		if (hasWifi)
			s.tab('wifi', _('Wi-Fi'), _('Set the desired Wi-Fi name and password.'));
		s.tab('extra', _('Options'));

		this.addWanOptions(s);
		this.addLanOptions(s);
		if (hasWifi)
			this.addWifiOptions(s);
		this.addExtraOptions(s);

		var self = this;
		return m.render().then(function(node) {
			var applied = takeVerifyMark();
			if (applied)
				window.setTimeout(function() { self.verifyConnection(applied); }, 0);
			/* определяем подключение сразу, без кнопки: если интернет уже
			 * работает, бэкенд отвечает после одного ping и форму не трогает.
			 * По setup_done не ориентируемся - прошивка может выставить его
			 * при первой загрузке, до того как человек открыл мастер. */
			else
				window.setTimeout(function() { self.runDetect('default', true); }, 0);

			node.insertBefore(E('style', { type: 'text/css' },
				'.cbi-value:has(.cbi-value-field input[type="checkbox"]){align-items:center}' +
				'.cbi-value:has(.cbi-value-field input[type="checkbox"])>.cbi-value-title{padding-top:0}' +
				'.routersetup-brand{display:flex;align-items:center;gap:16px;padding:4px 0 12px}' +
				'.routersetup-brand-logo{height:56px;width:auto;flex-shrink:0}' +
				'.routersetup-brand-text{min-width:0}' +
				'.routersetup-brand-text>h2{margin:0 0 2px}' +
				'.routersetup-brand-text>.cbi-map-descr{margin:0}' +
				'.routersetup-detect-result>.alert-message{margin:8px 0 0}' +
				'.routersetup-detect-result p{margin:0 0 4px}' +
				'.routersetup-detect-result ul{margin:4px 0 0 1.2em}'
			), node.firstChild);

			var title = node.querySelector('h2');
			var desc  = node.querySelector('.cbi-map-descr');
			var textCol = E('div', { 'class': 'routersetup-brand-text' });
			if (title) textCol.appendChild(title);
			if (desc)  textCol.appendChild(desc);
			node.insertBefore(E('div', { 'class': 'routersetup-brand' }, [
				E('img', {
					'class': 'routersetup-brand-logo',
					'src': L.resource('routersetup/logo.png'),
					'alt': ''
				}),
				textCol
			]), node.firstChild);
			return node;
		});
	}
});
