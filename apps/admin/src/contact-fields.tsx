import { Field, Input, Select, Textarea } from "@community-hub/ui";

export const ADDRESS_MAX_LENGTH = 500;
export const ADDRESS_TOO_LONG = "Address must be 500 characters or fewer.";

export const GENDER_OPTIONS = [
  { value: "", label: "None" },
  { value: "male", label: "Male" },
  { value: "female", label: "Female" },
  { value: "other", label: "Other" },
] as const;

export type ContactFormData = {
  givenName: string;
  familyName: string;
  email: string;
  phone: string;
  dateOfBirth: string;
  // "" is not set; otherwise male, female or other.
  gender: string;
  address: string;
};

export type ContactSourceProp = {
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
};

export const initialFormData: ContactFormData = {
  givenName: "",
  familyName: "",
  email: "",
  phone: "",
  dateOfBirth: "",
  gender: "",
  address: "",
};

// The address is trimmed before it is counted and sent; line breaks inside it are kept.
export function addressTooLong(data: ContactFormData): boolean {
  return data.address.trim().length > ADDRESS_MAX_LENGTH;
}

export function ContactFields({
  prefix,
  data,
  onChange,
  dobHelp,
  source,
  details,
}: {
  prefix: string;
  data: ContactFormData;
  onChange: (data: ContactFormData) => void;
  dobHelp?: string;
  source?: ContactSourceProp;
  // Gender and address, for the screens that save them (All Contacts).
  details?: boolean;
}) {
  return (
    <>
      <Field label="Given name">
        <Input
          id={`${prefix}-given-name`}
          value={data.givenName}
          onChange={(e) => onChange({ ...data, givenName: e.target.value })}
          required
        />
      </Field>
      <Field label="Family name">
        <Input
          id={`${prefix}-family-name`}
          value={data.familyName}
          onChange={(e) => onChange({ ...data, familyName: e.target.value })}
          required
        />
      </Field>
      <Field label="Email">
        <Input
          id={`${prefix}-email`}
          type="email"
          value={data.email}
          onChange={(e) => onChange({ ...data, email: e.target.value })}
        />
      </Field>
      <Field label="Phone">
        <Input
          id={`${prefix}-phone`}
          type="tel"
          value={data.phone}
          onChange={(e) => onChange({ ...data, phone: e.target.value })}
        />
      </Field>
      <Field label="Date of birth" {...(dobHelp !== undefined ? { help: dobHelp } : {})}>
        <Input
          id={`${prefix}-dob`}
          type="date"
          value={data.dateOfBirth}
          onChange={(e) => onChange({ ...data, dateOfBirth: e.target.value })}
        />
      </Field>
      {details ? (
        <>
          <Field label="Gender">
            <Select
              id={`${prefix}-gender`}
              value={data.gender}
              onChange={(e) => onChange({ ...data, gender: e.target.value })}
            >
              {GENDER_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Address" {...(addressTooLong(data) ? { error: ADDRESS_TOO_LONG } : {})}>
            <Textarea
              id={`${prefix}-address`}
              value={data.address}
              onChange={(e) => onChange({ ...data, address: e.target.value })}
            />
          </Field>
        </>
      ) : null}
      {source ? (
        <Field label="Source">
          <Select
            id={`${prefix}-source`}
            value={source.value}
            onChange={(e) => source.onChange(e.target.value)}
          >
            {source.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </Select>
        </Field>
      ) : null}
    </>
  );
}
