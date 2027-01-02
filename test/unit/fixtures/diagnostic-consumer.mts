// Compiled as a strict downstream consumer against the published declarations, not src.
import type {
    ChoiceList, ChoiceWriter, EffectiveColumn, EffectiveSchema, EffectiveSchemaResult,
    FieldBehavior, FieldNameCheck
} from '../../../dist/index.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// Freeze the existing methods only. Separate diagnostic methods and types remain additive.
type Schema = Assert<Equal<Awaited<ReturnType<EffectiveSchema['read']>>, EffectiveSchemaResult>>;
type Keys = Assert<Equal<Awaited<ReturnType<FieldBehavior['checkFields']>>, FieldNameCheck>>;
type Choices = Assert<Equal<Awaited<ReturnType<ChoiceWriter['getChoices']>>, ChoiceList>>;
type CheckShape = Assert<Equal<FieldNameCheck, {
    table: string;
    unknown: Array<{ name: string; suggestions: string[] }>;
    displayConditions: string[];
}>>;
type SchemaFields = Assert<Equal<keyof EffectiveSchemaResult, 'table' | 'ancestors' | 'columns' | 'counts' | 'status' | 'warnings'>>;
type ColumnFields = Assert<Equal<keyof EffectiveColumn,
    'name' | 'label' | 'type' | 'maxLength' | 'mandatory' | 'readOnly' | 'active' | 'reference' | 'definedOn' |
    'inherited' | 'overriddenOn' | 'default' | 'choices' | 'hint' | 'system'>>;
type ChoiceFields = Assert<Equal<keyof ChoiceList, 'table' | 'element' | 'language' | 'column' | 'choiceSet' | 'choices'>>;

async function legacy(schema: EffectiveSchema, behavior: FieldBehavior, writer: ChoiceWriter) {
    const { columns, status } = await schema.read('incident', { inlineChoices: 5000, includeInactive: false });
    const field: EffectiveColumn | undefined = columns.find(c => c.active && c.inherited && c.definedOn === 'task');
    const reference: string | undefined = field?.reference;
    const coverage: 'complete' | 'partial' = status;
    const check = await behavior.checkFields('incident', { state: '47' });
    const list = await writer.getChoices('incident', 'state', { language: 'en' });
    const active: string[] = list.choices.filter(c => !c.inactive).map(c => c.value);
    return { reference, coverage, check, active };
}
