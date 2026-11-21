using Lighthouse.Api.Models;

namespace Lighthouse.Api.Pipelines
{
    public interface IQueryShaper
    {
        ChartResult Apply(string terms, ChartQuery query);
    }

    public class EnhancedQueryShaper : IQueryShaper
    {
        public ChartResult Apply(string terms, ChartQuery query)
        {
            return new ChartResult { Hits = terms.Length * 2 };
        }
    }

    public class LegacyQueryShaper : IQueryShaper
    {
        public ChartResult Apply(string terms, ChartQuery query)
        {
            return new ChartResult { Hits = terms.Length };
        }
    }

    public class RelevancePipeline
    {
        private readonly EnhancedQueryShaper _enhancedShaper;
        private readonly LegacyQueryShaper _legacyShaper;

        public RelevancePipeline(EnhancedQueryShaper enhancedShaper, LegacyQueryShaper legacyShaper)
        {
            _enhancedShaper = enhancedShaper;
            _legacyShaper = legacyShaper;
        }

        public ChartResult ApplyChartTerms(ChartContext context, ChartQuery query)
        {
            var shaper = context.Enhanced ? (IQueryShaper)_enhancedShaper : _legacyShaper;
            return shaper.Apply(context.Terms, query);
        }
    }
}
