{{/*
Expand the name of the chart.
*/}}
{{- define "actguard.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "actguard.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/*
Create chart name and version as used by the chart label.
*/}}
{{- define "actguard.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Common labels
*/}}
{{- define "actguard.labels" -}}
helm.sh/chart: {{ include "actguard.chart" . }}
{{ include "actguard.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/*
Selector labels
*/}}
{{- define "actguard.selectorLabels" -}}
app.kubernetes.io/name: {{ include "actguard.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/*
OTel collector fullname
*/}}
{{- define "actguard.otelCollectorName" -}}
{{- printf "%s-otel-collector" (include "actguard.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Ephemeral test PostgreSQL fullname
*/}}
{{- define "actguard.testPostgresName" -}}
{{- printf "%s-test-postgres" (include "actguard.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}
