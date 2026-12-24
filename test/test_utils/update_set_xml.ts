/** Builds the XML export of an update set, as the platform's Export to XML writes it. */
export interface XmlUpdate {
    sysId: string;
    name: string;
    table: string;
    /** Field elements of the record, without its sys_id. */
    body: string;
    recordSysId: string;
    action?: string;
    remoteSet?: string;
}

const escape = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function updateXml(update: XmlUpdate, set: string): string {
    const action = update.action ?? 'INSERT_OR_UPDATE';
    const payload = `<?xml version="1.0" encoding="UTF-8"?><record_update table="${update.table}"><${update.table} action="${action}">${update.body}<sys_id>${update.recordSysId}</sys_id></${update.table}></record_update>`;
    return `<sys_update_xml action="INSERT_OR_UPDATE"><action>${action}</action><application display_value="Global">global</application><category>customer</category><comments/><name>${update.name}</name>` +
        `<payload>${escape(payload)}</payload><remote_update_set display_value="x">${update.remoteSet ?? set}</remote_update_set><replace_on_upgrade>false</replace_on_upgrade><sys_id>${update.sysId}</sys_id>` +
        `<table/><target_name>${update.name}</target_name><type>Test</type><update_domain>global</update_domain><update_set/><view/></sys_update_xml>`;
}

export function updateSetXml(set: { sysId: string; remoteSysId: string; name: string; state?: string }, updates: XmlUpdate[], extra = ''): string {
    return `<?xml version="1.0" encoding="UTF-8"?><unload unload_date="2026-12-24 12:00:00"><sys_remote_update_set action="INSERT_OR_UPDATE"><application display_value="Global">global</application>` +
        `<application_name>Global</application_name><application_scope>global</application_scope><description>test only</description><name>${set.name}</name><remote_sys_id>${set.remoteSysId}</remote_sys_id>` +
        `<state>${set.state ?? 'loaded'}</state><sys_class_name>sys_remote_update_set</sys_class_name><sys_id>${set.sysId}</sys_id><update_set/></sys_remote_update_set>${updates.map(update => updateXml(update, set.sysId)).join('')}${extra}</unload>`;
}
